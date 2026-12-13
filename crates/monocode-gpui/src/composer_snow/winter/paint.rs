use super::{BLADE, HOME, Leg, MIN_WIDTH, Route, SnowSimulation, Winter, lerp, smoothstep};
use crate::project_settings::{REST_SPRITES, SpriteFrame, TALK_SPRITES, paint_sprite};
use gpui::{Bounds, Hsla, Pixels, Point, Window, fill, point, px, rgb, size};
use monocode_core::project_appearance::MASCOTS;

const ICE: u32 = 0xa8bdd1;
const PINE: u32 = 0x486079;
const WARM: u32 = 0xffbd65;
const SCARF: u32 = 0xc73f45;
const UNIT: f32 = 2.5;

// Measure the actual silhouette in each 8×8 pose. The dinosaur's head
// is offset and the mushroom and frog move their faces between frames.
fn accessories(name: &str, rows: &SpriteFrame, talk: bool) -> (f32, f32, f32, f32) {
    let (neck, eyes) = match name {
        "dino" => (3, 1),
        "cat" | "crab" => (4, 3),
        "mushroom" => (5, if talk { 4 } else { 3 }),
        "frog" if talk => (3, 1),
        "robot" | "rocket" | "skull" => (3, 2),
        _ => (4, 2),
    };
    let row = rows[neck];
    let left = row.find('#').unwrap_or(2) as f32;
    let right = row.rfind('#').unwrap_or(5) as f32 + 1.;
    (
        (left - 4.) * UNIT,
        (right - 4.) * UNIT,
        (neck as f32 - 8.) * UNIT,
        (eyes as f32 - 8.) * UNIT,
    )
}

// Local coordinates are relative to the composer rim. Snap both edges of
// adjoining pixels to the device grid, including at fractional display scales.
struct Canvas<'a> {
    window: &'a mut Window,
    origin: Point<Pixels>,
    snow: u32,
}

impl Canvas<'_> {
    fn rect(&mut self, x: f32, y: f32, w: f32, h: f32, color: u32, alpha: f32) {
        if alpha <= 0. || w <= 0. || h <= 0. {
            return;
        }
        let scale = self.window.scale_factor();
        let snap = |v: Pixels| (v * scale).round() / scale;
        let left = snap(self.origin.x + px(x));
        let top = snap(self.origin.y + px(y));
        let right = snap(self.origin.x + px(x + w));
        let bottom = snap(self.origin.y + px(y + h));
        let ink: Hsla = rgb(color).into();
        self.window.paint_quad(fill(
            Bounds::new(point(left, top), size(right - left, bottom - top)),
            ink.opacity(alpha),
        ));
    }

    fn pine(&mut self, x: f32, ground: f32, unit: f32) {
        self.rect(x - unit, ground - 6. * unit, 2. * unit, 7. * unit, PINE, 1.);
        for tier in (0..3).rev() {
            for row in 0..5 {
                let y = ground - (14 - tier * 3 - row) as f32 * unit;
                let half = (tier + row) as f32 * unit;
                let ink = if row < 2 { ICE } else { PINE };
                self.rect(x - half, y, 2. * half + unit, unit, ink, 1.);
                if row > 1 {
                    self.rect(x - half, y, unit * 1.5, unit, self.snow, 0.8);
                }
            }
        }
    }
}

impl Winter {
    fn size_factor(&self, w: f32) -> f32 {
        match self.leg {
            Leg::Home => 0.,
            Leg::Out => smoothstep(0., 0.32, self.progress * self.duration(w)),
            Leg::Back => smoothstep(0., 0.32, (1. - self.progress) * self.duration(w)),
            _ => 1.,
        }
    }

    pub(in crate::composer_snow) fn paint_landscape(
        &self,
        bounds: Bounds<Pixels>,
        sim: &SnowSimulation,
        light: bool,
        window: &mut Window,
    ) {
        let w = bounds.size.width.as_f32();
        if w < MIN_WIDTH {
            return;
        }
        let mut c = Canvas {
            window,
            origin: bounds.origin,
            snow: if light { 0x7190ae } else { 0xe2edf6 },
        };
        for (x, unit) in [
            (24., 1.25),
            (41., 2.1),
            (96., 1.),
            (w - 46., 1.25),
            (w - 28., 1.8),
        ] {
            c.pine(x, -sim.drift_at(x) + 1., unit);
        }
        let y = 1. - sim.drift_at(HOME);
        let t = sim.elapsed;
        for i in 0..8 {
            let u = (t * 0.25 + i as f32 / 8.).fract();
            let x = HOME + 10. + u * (7. + 2. * (8. * u - t).sin());
            c.rect(
                x,
                y - 21. - 23. * u,
                1.5 + 2. * u,
                2.,
                c.snow,
                0.29 * (1. - u),
            );
        }
        c.rect(HOME - 8., y - 12., 25., 15., 0x644e43, 1.);
        c.rect(HOME + 6., y - 12., 11., 15., 0x433c3a, 1.);
        c.rect(HOME + 10., y - 22., 3., 7., PINE, 1.);
        for i in 0..8 {
            let d = i as f32;
            c.rect(HOME - d, y - 20. + d, 12. + 2. * d, 1., PINE, 1.);
            c.rect(HOME - d, y - 20. + d, 2. * d, 1., 0x776151, 1.);
            c.rect(HOME - 1. - d, y - 20. + d, 3., 1.5, c.snow, 1.);
            c.rect(HOME + d, y - 20. + d, 12., 1., ICE, 0.8);
        }
        c.rect(HOME - 1., y - 21., 14., 2., c.snow, 1.);
        c.rect(HOME + 6., y - 13., 14., 1.5, c.snow, 1.);
        c.rect(HOME - 2., y - 9., 4., 9., 0x24303e, 1.);
        if self.mascot.is_some() && self.leg != Leg::Home {
            c.rect(HOME - 2., y - 9., 4., 9., WARM, 1. - self.size_factor(w));
        }
        for offset in [-6., 4., 11.] {
            c.rect(
                HOME + offset,
                y - 9.,
                2.5,
                3.5,
                WARM,
                0.88 + 0.1 * (t + offset).sin(),
            );
        }
    }

    pub(in crate::composer_snow) fn paint_mascot(
        &self,
        bounds: Bounds<Pixels>,
        sim: &SnowSimulation,
        light: bool,
        window: &mut Window,
    ) {
        let Some((index, color)) = self.mascot else {
            return;
        };
        let w = bounds.size.width.as_f32();
        let scale = self.size_factor(w);
        if scale < 0.05 || w < MIN_WIDTH {
            return;
        }
        let x = self.x(w);
        let (from, to) = self.segment(w);
        let dir = if self.leg == Leg::Throw {
            self.direction()
        } else {
            (to - from).signum()
        };
        let skiing = self.route == Route::Ski;
        let walking = self.leg != Leg::Throw && !skiing;
        let stride = (x * 0.35).sin();
        let jump = if skiing && self.leg == Leg::Out {
            // Glide across the prepared center first, then hop off the far lip.
            let u = ((self.progress - 0.64) / 0.16).clamp(0., 1.);
            56. * u * (1. - u)
        } else {
            0.
        };
        let ground = -sim.drift_at(x);
        let y = ground
            - if skiing {
                3. + jump
            } else if walking {
                stride.abs()
            } else {
                0.
            };
        let mut c = Canvas {
            window,
            origin: bounds.origin + point(px(x), px(y)),
            snow: if light { 0x6485ab } else { 0xe2edf6 },
        };
        let side = px(20. * scale);
        let talk = walking && stride > 0.;
        let rows = if talk {
            &TALK_SPRITES[index]
        } else {
            &REST_SPRITES[index]
        };
        paint_sprite(
            Bounds::new(c.origin - point(side / 2., side), size(side, side)),
            rows,
            dir < 0.,
            rgb(color).into(),
            c.window,
        );
        // Accessories share the sprite's local transform, including the door transition.
        let snow = c.snow;
        let mut rect = |dx: f32, dy: f32, width: f32, height: f32, ink: u32, alpha: f32| {
            let left = if dir < 0. { -dx - width } else { dx };
            c.rect(
                left * scale,
                dy * scale,
                width * scale,
                height * scale,
                ink,
                alpha,
            )
        };
        let (left, right, neck, eyes) = accessories(MASCOTS[index], rows, talk);
        // A short knot and stepped tail read as fabric rather than a third ski.
        let flutter = (sim.elapsed * 8.).sin();
        rect(left, neck, right - left, 2., SCARF, 1.);
        rect(left - 1., neck - 0.5, 3., 3., 0xf15d54, 1.);
        rect(left - 4., neck + 1., 4., 2.5, SCARF, 1.);
        rect(left - 7., neck + 2. + flutter, 4., 2., 0xf15d54, 1.);
        if skiing {
            let center = (left + right) * 0.5;
            rect(center - 6., eyes - 0.5, 12., 3.5, 0x263c50, 1.);
            for offset in [-1., 1.] {
                rect(center + offset * 2.75 - 2., eyes, 4., 2., 0xa6e7fb, 1.);
                rect(-17. + 3. * offset, offset, 34., 2., 0xe78248, 1.);
                rect(16. + 3. * offset, offset - 2., 3., 3., WARM, 1.);
            }
            if jump < 1. {
                for i in 0..7 {
                    let u = (sim.elapsed * 2.5 + i as f32 / 7.).fract();
                    rect(
                        -13. - u * 25.,
                        -20. * u * (1. - u),
                        1.5,
                        1.5,
                        snow,
                        0.8 * (1. - u),
                    );
                }
            }
            return;
        }
        if self.route == Route::Stroll {
            return;
        }
        let p = self.progress;
        let throwing = self.leg == Leg::Throw;
        let lift = if throwing {
            smoothstep(0., 0.26, p) * (1. - smoothstep(0.5, 0.94, p))
        } else {
            0.
        };
        let blade = -1. - 13. * lift;
        for i in 0..8 {
            let u = i as f32 / 7.;
            rect(7. + 11. * u, lerp(-9., blade - 2., u), 2., 2., 0xd7985a, 1.);
        }
        rect(BLADE - 4., blade - 6., 3., 7., PINE, 1.);
        rect(BLADE - 2., blade - 3., 4., 4., ICE, 1.);
        rect(BLADE, blade - 1., 7., 2., ICE, 1.);
        let pile = (self.load * 0.5).sqrt().min(9.);
        let center = self.route == Route::Center;
        if !throwing || p < 0.25 {
            if self.leg != Leg::Back {
                let offset = if self.leg == Leg::Spread {
                    // The pile stays where it landed until the blade catches up.
                    (self.segment(w).0 + 12. - x).max(0.)
                } else {
                    0.
                };
                rect(BLADE + offset, blade - pile - 1., 7., pile, snow, 1.);
            }
            return;
        }
        // The same powder lands just ahead of the blade for spreading, or
        // clears the outside wall and fades before reaching the controls.
        if center {
            let landed = smoothstep(0.76, 0.97, p);
            rect(BLADE + 12., -pile - 2., 7., pile, snow, landed);
        }
        for i in 0..18 {
            let phase = i as f32 * 2.4;
            let u = ((p - 0.25 - 0.05 * phase.cos()) / 0.69).clamp(0., 1.);
            let end = if center {
                12. + 5. * phase.sin()
            } else {
                33. + 3. * phase.sin()
            };
            let dx = BLADE + end * (2. * u - u * u);
            let dy = lerp(-16., if center { -3. } else { 54. }, u)
                - (if center { 52. } else { 100. } + 12. * phase.sin()) * u * (1. - u);
            let r = (1.6 + phase.cos()) * (pile / 6.).min(1.);
            rect(dx, dy, r, r, snow, 1. - smoothstep(0.64, 1., u));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scarves_cover_the_neck_below_the_eyes_in_both_poses() {
        for (index, name) in MASCOTS.iter().enumerate() {
            for (talk, rows) in [(false, &REST_SPRITES[index]), (true, &TALK_SPRITES[index])] {
                let (left, right, neck, eyes) = accessories(name, rows, talk);
                assert!(neck >= eyes + UNIT && neck <= -3. * UNIT, "{name}");
                let row = &rows[(8. + neck / UNIT) as usize];
                for x in [left, right - UNIT] {
                    assert_eq!(row.as_bytes()[(4. + x / UNIT) as usize], b'#', "{name}");
                }
            }
        }
    }
}
