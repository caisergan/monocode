use super::{ComposerSnow, SnowSimulation};
use crate::{composer_snow::SCENE_HEIGHT, superhero::Ink};
use gpui::{Bounds, Pixels, Point, Window, point, px};

const HOME: f32 = 66.;
const ICE: u32 = 0xa8bdd1;
const PINE: u32 = 0x486079;
const STEEL: u32 = 0x162233;
const GLASS: u32 = 0x22354f;
const EDGE: u32 = 0x365278;
const CYAN: u32 = 0x7dd3fc;
const FROST: u32 = 0xf0f9ff;

pub(crate) fn tower_home(width: f32) -> Option<f32> {
    (width >= 300.).then_some(HOME)
}

fn pine(c: &mut Ink, x: f32, ground: f32, unit: f32) {
    let snow = if c.light { 0x7190ae } else { 0xe2edf6 };
    c.tile(
        (x - unit, ground - 6. * unit),
        (2. * unit, 7. * unit),
        0.,
        PINE,
        1.,
    );
    for tier in (0..3).rev() {
        for row in 0..5 {
            let y = ground - (14 - tier * 3 - row) as f32 * unit;
            let half = (tier + row) as f32 * unit;
            let ink = if row < 2 { ICE } else { PINE };
            c.tile((x - half, y), (2. * half + unit, unit), 0., ink, 1.);
            if row > 1 {
                c.tile((x - half, y), (unit * 1.5, unit), 0., snow, 0.8);
            }
        }
    }
}

fn emblem(c: &mut Ink, y: f32) {
    c.glow((0., y), 11., 0x38bdf8, 0.9);
    c.ring((0., y), (5.9, 5.9), 0.85, CYAN, 0.9);
    let legs = [
        (-5., y + 6.5),
        (0.7, y - 5.8),
        (2.6, y - 5.8),
        (2.6, y + 4.),
    ];
    c.line(&legs, 3., STEEL, 0.85);
    c.line(&legs, 1.8, FROST, 1.);
    c.line(&[(-2.7, y + 1.), (3., y + 1.)], 1.5, FROST, 1.);
    c.shape(
        &[(1.7, y - 1.3), (5.7, y + 1.), (1.7, y + 3.3)],
        FROST,
        0xbae6fd,
        1.,
    );
}

fn tower(c: &mut Ink, drift: f32, time: f32) {
    // Keep the crown and insignia intact as rising snow covers the lower
    // floors. Leave room for the antenna and beacon inside the scene.
    let roof = (-48_f32).max(drift - SCENE_HEIGHT + 7.);
    let deck = roof + 16.;
    let edge = if c.light { 0x0d1725 } else { 0x709ac2 };
    let silhouette = [
        (-11., 1.),
        (-9., deck + 2.),
        (-8., roof),
        (6., roof + 4.),
        (7., deck),
        (11., 1.),
        (-11., 1.),
    ];
    c.shape(&silhouette, GLASS, STEEL, 1.);
    c.line(&silhouette, 1.2, edge, 1.);
    c.shape(
        &[(-10., 0.), (-8., deck), (-4., deck), (-5., 0.)],
        STEEL,
        GLASS,
        1.,
    );
    c.shape(
        &[(-4., deck), (6., deck), (10., 0.), (-5., 0.)],
        EDGE,
        GLASS,
        1.,
    );
    // Floor bands and vertical glass mullions.
    for floor in 0..7 {
        let y = deck + 4. + 3. * floor as f32;
        if y > -7. {
            break;
        }
        let shimmer = 0.56 + 0.21 * (time * 1.8 + floor as f32 * 2.7).sin();
        c.tile((-8., y), (3., 1.), 0., CYAN, shimmer * 0.65);
        c.tile((-3., y), (8., 1.), 0., 0xbae6fd, shimmer);
    }
    for x in [-4., 1., 5.] {
        c.line(&[(x, deck + 2.), (x + 0.8, -7.)], 0.8, CYAN, 0.54);
    }
    c.line(&[(6., deck), (10., -1.)], 1.2, CYAN, 0.75);
    c.line(&[(-8., roof), (-8., deck)], 1.1, CYAN, 0.65);
    // Cantilevered flight deck, swept steel brace and runway lights.
    c.shape(
        &[(5., deck), (21., deck), (7., deck + 10.)],
        EDGE,
        STEEL,
        1.,
    );
    c.line(&[(7., deck + 10.), (20., deck + 1.)], 1.2, edge, 1.);
    c.tile((-9., deck), (32., 3.), 0.5, STEEL, 1.);
    c.tile((-9., deck), (32., 1.), 0., FROST, 1.);
    for i in 0..5 {
        c.tile(
            (7. + 3. * i as f32, deck + 1.5),
            (2., 1.),
            0.,
            CYAN,
            0.77 + 0.2 * (time * 4. - i as f32).sin(),
        );
    }
    c.line(&[(-8.5, roof), (6.5, roof + 4.)], 1.4, FROST, 1.);
    emblem(c, roof + 9.);
    c.line(&[(-6., roof + 0.5), (-6., roof - 6.)], 1.1, edge, 1.);
    let beacon = (-6., roof - 6.);
    let pulse = 0.65 + 0.35 * (time * 3.1).sin();
    c.glow(beacon, 3.5, 0xff516b, pulse);
    c.dot(beacon, 1.1, 0xff546b, pulse);

    c.tile((-11., -6.), (22., 7.), 1., STEEL, 1.);
    c.tile((-6., -7.), (12., 8.), 1., EDGE, 1.);
    c.tile((-5., -6.), (10., 7.), 0., CYAN, 0.52);
    c.tile((-0.5, -6.), (1., 7.), 0., STEEL, 0.9);
    c.tile((-6., -7.), (12., 1.), 0., 0xbae6fd, 1.);
}

impl ComposerSnow {
    /// The overlay owns the timing, so the doorway fades with the patrol
    /// without another clock or a stale glow between visits.
    pub(crate) fn light_bay(&self, rim: Point<Pixels>, home: f32, alpha: f32, window: &mut Window) {
        let Ok(engine) = self.engine.lock() else {
            return;
        };
        let y = 1. - engine.sim.drift_at(home);
        drop(engine);
        let mut c = Ink {
            window,
            origin: rim + point(px(home), px(y)),
            dir: 1.,
            alpha,
            light: crate::theme::is_light(),
        };
        c.glow((0., -4.), 14., 0x38bdf8, 1.);
        c.tile((-5., -6.), (10., 5.), 0., FROST, 0.85);
    }
}

pub(in crate::composer_snow) fn paint_landscape(
    bounds: Bounds<Pixels>,
    sim: &SnowSimulation,
    light: bool,
    window: &mut Window,
) {
    let w = bounds.size.width.as_f32();
    let Some(home) = tower_home(w) else {
        return;
    };
    let mut c = Ink {
        window,
        origin: bounds.origin,
        dir: 1.,
        alpha: 1.,
        light,
    };
    for (x, unit) in [
        (21., 1.25),
        (38., 2.),
        (102., 1.2),
        (w - 46., 1.25),
        (w - 28., 1.8),
    ] {
        pine(&mut c, x, 1. - sim.drift_at(x), unit);
    }
    let drift = sim.drift_at(home);
    c.origin += point(px(home), px(1. - drift));
    tower(&mut c, drift, sim.elapsed);
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{Context, Render, canvas, prelude::*};

    #[gpui::test]
    fn tower_keeps_its_snowy_deck_and_beacon_above_the_drift(cx: &mut gpui::TestAppContext) {
        struct Skyline(bool);
        impl Render for Skyline {
            fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
                let light = self.0;
                canvas(
                    |_, _, _| {},
                    move |bounds, _, window, _| {
                        let mut sim = SnowSimulation::new(37, 12.);
                        sim.ensure_width(300.);
                        for (y, depth) in [(80., 0.), (160., 16.)] {
                            sim.drift.fill(depth);
                            let mut scene = bounds;
                            scene.size.width = px(300.);
                            scene.origin.y = px(y);
                            paint_landscape(scene, &sim, light, window);
                        }
                    },
                )
                .size_full()
            }
        }
        for light in [false, true] {
            let (_, visual) = cx.add_window_view(|window, _| {
                window.set_scale_factor(1.5);
                Skyline(light)
            });
            visual.run_until_parked();
            visual.update(|window, _| {
                let quads = window.painted_quads();
                let scale = window.scale_factor();
                for y in [80., 160.] {
                    let band = |v: f32| ((y - SCENE_HEIGHT) * scale..y * scale).contains(&v);
                    assert!(quads.iter().any(|q| band(q.bounds.top().0)
                        && q.background.as_solid() == Some(gpui::rgb(FROST).into())
                        && q.bounds.size.width.0 >= 31. * scale));
                    assert!(quads.iter().any(|q| band(q.bounds.top().0)
                        && q.background.as_solid().is_some_and(
                            |color| color.h == gpui::Hsla::from(gpui::rgb(0xff546b)).h
                        )));
                }
            });
        }
    }
}
