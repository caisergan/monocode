//! Local drawing coordinates follow the moving effect. Positive x faces
//! forward, positive y points down and the origin rests on the snow.
use super::{
    Power,
    choreography::{Frame, LAND, Pose, Stage, ease},
    departure, effects, sprite,
};
use crate::composer_snow::{ComposerSnow, Sweep};
use gpui::{
    Bounds, Hsla, PathBuilder, Pixels, Point, Window, fill, linear_color_stop, linear_gradient,
    point, px, rgb, size,
};

pub(super) type Pt = (f32, f32);
pub(super) const INK: u32 = 0x161831;
pub(super) const WHITE: u32 = 0xfffaff;

pub(crate) struct Ink<'a> {
    pub window: &'a mut Window,
    pub origin: Point<Pixels>,
    pub dir: f32,
    pub alpha: f32,
    pub light: bool,
}

impl Ink<'_> {
    fn point(&self, (x, y): Pt) -> Point<Pixels> {
        self.origin + point(px(x * self.dir), px(y))
    }

    fn color(&self, color: u32, alpha: f32) -> Hsla {
        Hsla::from(rgb(color)).opacity((alpha * self.alpha).clamp(0., 1.))
    }

    pub fn tile(&mut self, pos: Pt, extent: Pt, radius: f32, color: u32, alpha: f32) {
        let a = self.point(pos);
        let b = self.point((pos.0 + extent.0, pos.1 + extent.1));
        let scale = self.window.scale_factor();
        let snap = |v: Pixels| (v * scale).round() / scale;
        let x = snap(a.x.min(b.x));
        let y = snap(a.y);
        let w = snap(a.x.max(b.x)) - x;
        let h = snap(b.y) - y;
        if w > px(0.) && h > px(0.) {
            self.window.paint_quad(
                fill(
                    Bounds::new(point(x, y), size(w, h)),
                    self.color(color, alpha),
                )
                .corner_radii(px(radius).min(w / 2.).min(h / 2.)),
            );
        }
    }

    pub fn dot(&mut self, (x, y): Pt, r: f32, color: u32, alpha: f32) {
        self.tile((x - r, y - r), (r * 2., r * 2.), r, color, alpha);
    }

    pub fn glow(&mut self, pos: Pt, r: f32, color: u32, alpha: f32) {
        for (s, a) in [(1., 0.06), (0.76, 0.09), (0.5, 0.16), (0.25, 0.26)] {
            self.dot(pos, r * s, color, a * alpha);
        }
    }

    pub fn shape(&mut self, points: &[Pt], top: u32, bottom: u32, alpha: f32) {
        let mut path = PathBuilder::fill();
        path.move_to(self.point(points[0]));
        for &p in &points[1..] {
            path.line_to(self.point(p));
        }
        path.close();
        if let Ok(path) = path.build() {
            let gradient = linear_gradient(
                180.,
                linear_color_stop(self.color(top, alpha), 0.),
                linear_color_stop(self.color(bottom, alpha), 1.),
            );
            self.window.paint_path(path, gradient);
        }
    }

    pub fn line(&mut self, points: &[Pt], width: f32, color: u32, alpha: f32) {
        let mut path = PathBuilder::stroke(px(width));
        path.move_to(self.point(points[0]));
        for &p in &points[1..] {
            path.line_to(self.point(p));
        }
        if let Ok(path) = path.build() {
            self.window.paint_path(path, self.color(color, alpha));
        }
    }

    pub fn ring(&mut self, (x, y): Pt, (rx, ry): Pt, width: f32, color: u32, alpha: f32) {
        let pts: [Pt; 33] = std::array::from_fn(|i| {
            let a = i as f32 * std::f32::consts::TAU / 32.;
            (x + rx * a.cos(), y + ry * a.sin())
        });
        self.line(&pts, width, color, alpha);
    }
}

impl Frame {
    pub(super) fn sweeps(self, stage: Stage, pose: Pose) -> impl Iterator<Item = Sweep> {
        let recoil = self.hero.power == Power::Laser && self.time < LAND;
        let active =
            self.advanced() && pose.attack > 0.1 && (recoil || pose.jump < 1. || pose.flight > 0.);
        let sweeps = if active {
            self.power_sweeps(stage, pose)
        } else {
            [None; 2]
        };
        sweeps.into_iter().flatten()
    }

    fn power_sweeps(self, stage: Stage, pose: Pose) -> [Option<Sweep>; 2] {
        // Impact radius, residual snow depth and signed powder speed.
        let (radius, remaining, spray) = match self.hero.power {
            Power::Heat => (12., 0., 0.),
            Power::Repulsor => (21., 0., 0.),
            Power::Shield => (17., 0.5, 120.),
            Power::Surge => (9., 0.6, -155.),
            Power::Flame => (17., 0.2, 0.),
            Power::Rift => (15., 0., -50.),
            Power::Thunder => return super::thunder::sweeps(self.time, pose.target, stage.width),
            Power::Magnet => (13., 1., -80.),
            Power::Shockwave => (21., 1.4, 120.),
            Power::Grapple => (8., 0.7, -105.),
            Power::Laser => (23., 1., 70.),
            Power::Tide => (18., 0.3, 145.),
            Power::Prism => (12., 0.4, 85.),
            Power::Lasso => (10., 0.8, -120.),
        };
        // Don't punch a hole in the snow while a projectile is outbound
        // or the counter-beams are still locked. Flash carves continuously.
        if self.hero.power != Power::Surge
            && let Some(foe) = self.clash(stage)
        {
            if foe.age < 0. {
                return [None; 2];
            }
            if foe.age < 0.22 {
                return [
                    Some(Sweep {
                        from: foe.x,
                        to: foe.x,
                        radius,
                        remaining,
                        spray: spray * pose.dir,
                    }),
                    None,
                ];
            }
        }
        [
            Some(Sweep {
                from: self.sweep_start(stage),
                to: pose.target,
                radius,
                remaining,
                spray: spray * pose.dir,
            }),
            None,
        ]
    }
}

pub(crate) fn paint(
    frame: Frame,
    stage: Stage,
    rim: Point<Pixels>,
    snow: Option<&gpui::Entity<ComposerSnow>>,
    window: &mut Window,
    cx: &mut gpui::App,
) {
    if frame.opacity <= 0. {
        return;
    }
    let pose = frame.pose(stage, frame.time);
    let hero = frame.hero;
    let clash = frame.clash(stage);
    let impact_x = clash.filter(|foe| foe.age < 0.22).map(|foe| foe.x);
    let (ground, depth, foe_ground) = snow.map_or((0., 0., 0.), |entity| {
        let snow = entity.read(cx);
        let light = frame.bay_light();
        if let Some(home) = frame.tower(stage.width)
            && light > 0.
        {
            snow.light_bay(rim, home, light, window);
        }
        snow.contact(
            pose.x,
            impact_x.unwrap_or(pose.target),
            clash.map(|foe| foe.x),
            frame.sweeps(stage, pose),
        )
    });
    let height = |sample: Pose| {
        // An elevated tether or a wall run follows pane geometry. Surfing
        // and athletic leaps retain the drift as their local ground level.
        let off_rim = match hero.power {
            Power::Grapple | Power::Surge => ease(sample.lift / 48.),
            _ => sample.flight,
        };
        sample.lift + ground * (1. - off_rim)
    };
    let lift = height(pose);
    let mut ink = Ink {
        window,
        origin: rim + point(px(pose.x), px(-lift)),
        dir: pose.dir,
        alpha: frame.opacity,
        light: crate::theme::is_light(),
    };
    let snow_target = ((pose.target - pose.x) * pose.dir, lift - depth);
    let target = if let Some(foe) = clash {
        foe.paint(&mut ink, frame, pose, lift, foe_ground);
        foe.aim(&mut ink, frame, pose, lift - foe_ground, snow_target)
    } else {
        snow_target
    };
    if pose.lift < 16. {
        ink.tile(
            (-10., pose.lift - 2.),
            (20., 3.),
            1.5,
            INK,
            0.24 * (1. - pose.lift / 16.),
        );
    }
    // Resample the path rather than retaining stale coordinates on resize.
    // A stopped speedster shouldn't accumulate a stack of identical ghosts.
    for i in (1..=4).rev() {
        let past = (frame.time - i as f32 * 0.048).max(0.);
        let old = frame.pose(stage, past);
        let old_lift = height(old);
        let dx = old.x - pose.x;
        let dy = lift - old_lift;
        let strength = (1. - i as f32 / 5.) * (dx.hypot(dy) / 12.).min(1.);
        if strength < 0.02 {
            continue;
        }
        if hero.power == Power::Surge {
            let mut ghost = Ink {
                window: ink.window,
                origin: rim + point(px(old.x), px(-old_lift)),
                dir: old.dir,
                alpha: frame.opacity * strength * 0.52,
                light: ink.light,
            };
            ghost.glow((0., -17.), 20., hero.primary, 1.);
            ghost.glow((3., -20.), 13., hero.glow, 1.);
            sprite::body(&mut ghost, hero, old, past);
        } else {
            let x = dx * pose.dir;
            let y = dy - 17. + (past * 12.).sin() * 3.;
            ink.line(
                &[(x, y), (x + 6., y - 1.)],
                1.,
                hero.primary,
                strength * 0.3,
            );
        }
    }
    sprite::costume(&mut ink, hero, pose, frame.time);
    let anchor = (
        ((stage.left + stage.right) * 0.5 - pose.x) * pose.dir,
        lift - stage.height,
    );
    effects::behind(&mut ink, frame, pose, target, anchor, stage);
    sprite::body(&mut ink, hero, pose, frame.time);
    effects::foreground(&mut ink, frame, pose, target);
    if snow.is_some()
        && !clash.is_some_and(|foe| foe.age < 0.)
        && depth > 0.25
        && pose.attack > 0.
        && matches!(hero.power, Power::Heat | Power::Flame | Power::Repulsor)
    {
        let source = impact_x.map_or(snow_target, |x| ((x - pose.x) * pose.dir, lift - depth));
        effects::steam(&mut ink, source, frame.time, pose.attack);
    }
    departure::flourish(&mut ink, frame);
    departure::speech(frame, stage, pose.x, lift, rim, window, cx);
}
