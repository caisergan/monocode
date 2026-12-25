use super::SnowSimulation;
use gpui::{Bounds, Hsla, Pixels, Point, Window, fill, point, px, rgb, size};

const HOME: f32 = 66.;
const MIN_WIDTH: f32 = 300.;
const ICE: u32 = 0xa8bdd1;
const PINE: u32 = 0x486079;
const WARM: u32 = 0xffbd65;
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

pub(in crate::composer_snow) fn paint_landscape(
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
