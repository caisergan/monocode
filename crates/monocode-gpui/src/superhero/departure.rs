//! A short greeting while the hero walks out. Effects face the direction
//! of travel, but the lettering always uses the pane's coordinate system.
use super::{
    Power,
    choreography::{Frame, LAUNCH, Stage, ease},
    effects,
    paint::{Ink, Pt, WHITE},
};
use gpui::{App, FontWeight, Hsla, Pixels, Point, TextAlign, TextRun, Window, point, px, rgb};
use std::f32::consts::TAU;

const PAPER: u32 = 0xfbfdff;
const OUTLINE: u32 = 0x141826;

pub(super) fn speech(
    frame: Frame,
    stage: Stage,
    x: f32,
    lift: f32,
    rim: Point<Pixels>,
    window: &mut Window,
    cx: &mut App,
) {
    let t = frame.time;
    let alpha = frame.opacity * ease((t - 0.18) / 0.14) * ease((LAUNCH - t) / 0.23);
    if alpha <= 0.01 {
        return;
    }
    let mut font = window.text_style().font();
    font.weight = FontWeight::BOLD;
    let run = TextRun {
        len: frame.quote.len(),
        font,
        color: Hsla::from(rgb(OUTLINE)).opacity(alpha),
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    let shape = |size| {
        window.text_system().shape_line(
            frame.quote.into(),
            px(size),
            std::slice::from_ref(&run),
            None,
        )
    };
    let mut line = shape(10.);
    let available = stage.right - stage.left - 16.;
    if line.width.as_f32() > available - 20. {
        line = shape(10. * (available - 20.) / line.width.as_f32());
    }
    // Leave room for the tail between the rounded corners even for short lines.
    let width = (line.width.as_f32().ceil() + 20.).clamp(40., available);
    let height = 23.;
    let left = (x - width / 2.).clamp(
        stage.left + 8.,
        (stage.right - width - 8.).max(stage.left + 8.),
    );
    let p = ((t - 0.18) / 0.3).clamp(0., 1.);
    let bounce = 8. * (1. - p).powi(2) * (p * TAU).cos();
    let top = (-lift - 46. - height + bounce).max(6. - stage.height);
    let mut c = Ink {
        window,
        origin: rim + point(px(left), px(top)),
        dir: 1.,
        alpha,
        light: crate::theme::is_light(),
    };
    let tail = (x - left).clamp(10., width - 10.);
    let root = (tail + 5.).clamp(16., width - 16.);
    // Draw the tail first, with its base hidden under the rounded card.
    for (inset, color) in [(0., frame.hero.primary), (1.5, OUTLINE), (2.75, PAPER)] {
        if inset == 0. {
            c.tile((-1., 2.), (width + 2., height + 2.), 11., OUTLINE, 0.12);
            c.tile((0., 2.), (width, height), 11., OUTLINE, 0.18);
        }
        let base = height - inset - 1.;
        let half = 6. - inset;
        c.shape(
            &[
                (root - half, base),
                (tail, height + 7. - inset * 1.6),
                (root + half, base),
            ],
            color,
            color,
            1.,
        );
        c.tile(
            (inset, inset),
            (width - inset * 2., height - inset * 2.),
            11. - inset,
            color,
            1.,
        );
    }
    let _ = line.paint(
        c.origin,
        px(height),
        TextAlign::Center,
        Some(px(width)),
        window,
        cx,
    );
}

fn glint(c: &mut Ink, (x, y): Pt, r: f32, color: u32, alpha: f32) {
    c.glow((x, y), r * 1.6, color, alpha);
    let star: [Pt; 8] = std::array::from_fn(|i| {
        let angle = i as f32 * TAU / 8.;
        let reach = if i % 2 == 0 { r } else { r * 0.24 };
        (x + angle.cos() * reach, y + angle.sin() * reach)
    });
    c.shape(&star, WHITE, color, alpha);
    c.dot((x, y), 1.1, WHITE, alpha);
}

pub(super) fn flourish(c: &mut Ink, frame: Frame) {
    let t = frame.time;
    if !(0.1..1.2).contains(&t) {
        return;
    }
    let u = (t - 0.1) / 1.1;
    let alpha = ease(u * 6.) * ease((1. - u) * 3.);
    let flash = 1. - ease((u - 0.32).abs() * 3.);
    let r = 3. + 5. * flash;
    let glow = frame.hero.glow;
    match frame.hero.power {
        Power::Laser => {
            c.line(&[(-9., -27.), (14., -27.)], 1., 0xff2847, flash);
            glint(c, (-3. + 11. * ease(u * 2.), -27.), r, 0xff2542, alpha);
        }
        Power::Rift => {
            let center = (10., -18.);
            let radius = 5. + 7. * ease(u);
            c.ring(center, (radius, radius), 1., glow, alpha);
            for i in 0..5 {
                let a = u * TAU + i as f32 * TAU / 5.;
                glint(
                    c,
                    (center.0 + a.cos() * radius, center.1 + a.sin() * radius),
                    2.5,
                    glow,
                    alpha,
                );
            }
        }
        Power::Thunder => {
            for s in [-1., 1.] {
                effects::arc(
                    c,
                    (11., -22.),
                    (18. + s * 7., -32. + 4. * (t * 18.).sin()),
                    t + s,
                    glow,
                    alpha,
                );
            }
        }
        Power::Repulsor => {
            glint(c, (-3., -20.), r, glow, alpha);
            glint(c, (11., -17.), r * 0.6, WHITE, alpha);
        }
        Power::Shockwave | Power::Shield => glint(
            c,
            (7. + 10. * u, -19. - 5. * (u * TAU).sin()),
            r,
            glow,
            alpha,
        ),
        Power::Flame => {
            for i in 0..8 {
                let a = i as f32 * 2.4;
                let v = (u * 1.6 + i as f32 / 8.).fract();
                let pos = (13. * a.sin() - 7. * v, -10. - 28. * v);
                c.dot(pos, 2.4 - v, 0xff5323, alpha * (1. - v));
                c.dot(pos, 1., glow, alpha);
            }
        }
        Power::Magnet => {
            for s in [-1., 1.] {
                let (x, y) = (s * 16. * (u * TAU).cos(), -16. + s * 8. * (u * TAU).sin());
                c.glow((x, y), 6., glow, alpha);
                c.shape(
                    &[(x - 3., y), (x + 2., y - 4.), (x + 1., y + 2.)],
                    WHITE,
                    0x687891,
                    alpha,
                );
            }
        }
        Power::Heat => {
            let pos = (-7. - 11. * u, -22. + 6. * u);
            c.glow(pos, 12., 0xff1e29, alpha);
            glint(c, pos, r, 0xffce53, alpha);
        }
        Power::Grapple => {
            for i in 0..4 {
                c.dot(
                    (-6. - u * (10. + i as f32 * 3.), -3. - u * 4. * i as f32),
                    3. + 4. * u,
                    0x98a7bb,
                    alpha * 0.28,
                );
            }
            effects::bat(
                c,
                (-9. - u * 21., -14. - u * 20.),
                0.3 * (u * TAU * 3.).sin(),
                0.55,
                alpha,
            );
        }
        Power::Surge => {
            for i in 0..3 {
                let offset = i as f32 * 5.;
                effects::arc(
                    c,
                    (-6., -8. - offset),
                    (-19. - 18. * u, -4. - offset),
                    t + offset,
                    glow,
                    alpha,
                );
            }
        }
        Power::Lasso => {
            glint(c, (1., -31.), r * 0.75, glow, alpha);
            glint(c, (7., -19.), r, 0xffce52, alpha * ease(u * 3.));
        }
        Power::Prism => {
            c.ring((11., -18.), (r, r), 1., 0x45fb82, alpha * 0.85);
            glint(c, (11., -18.), r, glow, alpha);
        }
        Power::Tide => {
            for i in 0..6 {
                let v = (u * 1.4 - i as f32 * 0.08).clamp(0., 1.);
                let pos = (9. + 21. * v, -12. - 59. * v * (1. - v) + 9. * v);
                c.dot(pos, 2., 0x29b8ef, alpha);
                c.dot((pos.0 - 0.5, pos.1 - 0.5), 1., WHITE, alpha);
            }
        }
    }
}
