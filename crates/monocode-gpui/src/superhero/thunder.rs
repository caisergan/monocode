//! Thor stores the charge for an entire lap. The launch ring and the
//! discharge stay on the rim even when the sprite leaves those positions.
use super::{
    choreography::{LAND, LAUNCH, Pose, Stage, ease},
    effects::arc,
    paint::{INK, Ink, Pt, WHITE},
};
use crate::composer_snow::Sweep;
use gpui::{point, px};
use std::f32::consts::{PI, TAU};

const BRACE: f32 = 1.05;
const TAKEOFF: f32 = 0.26;
const DIVE: f32 = 0.80;
pub(super) const HOLD: f32 = 0.45;
const BLAST: f32 = 0.55;
const DECAY: f32 = 1.35;
const REACH: f32 = 95.;
const HAMMER: Pt = (11., -32.);
const CYAN: u32 = 0x67e8ff;
const BLUE: u32 = 0x258cff;

pub(super) fn pads(stage: Stage, home: f32, start: f32, mirror: bool) -> (f32, f32, f32) {
    let w = stage.width;
    let mut launch = start;
    let mut landing = w - (w * 0.27).min(REACH + 8.);
    // Leave space for the two ground bolts, but never strike the jump button.
    if let Some(o) = stage.obstacle {
        let (left, right) = if mirror {
            (w - o.right, w - o.left)
        } else {
            (o.left, o.right)
        };
        launch = launch.min(left - 65.).max(home);
        landing = landing.max(right + 65.).min(w - 24.);
    }
    (launch, landing, BRACE)
}

pub(super) fn charge(t: f32) -> f32 {
    if t >= LAND {
        0.
    } else {
        ease((t - BRACE) / (LAUNCH - BRACE))
    }
}

pub(super) fn horizontal(u: f32) -> f32 {
    let rise = TAKEOFF / (LAND - LAUNCH);
    ((u - rise) / (DIVE - rise)).clamp(0., 1.)
}

pub(super) fn altitude(u: f32) -> f32 {
    let rise = 1. - (1. - u / 0.22).max(0.).powi(3);
    let dive = ((u - DIVE) / (1. - DIVE)).max(0.);
    rise * (0.9 + 0.09 * (u * TAU * 1.5).cos()) * (1. - dive * dive)
}

pub(super) fn planted(t: f32) -> bool {
    (LAND..LAND + HOLD).contains(&t)
}

pub(super) fn slam(t: f32) -> f32 {
    if t < LAND {
        0.
    } else {
        1. - ease((t - LAND) / DECAY)
    }
}

fn radius(age: f32) -> f32 {
    15. + (REACH - 15.) * (1. - (1. - age / BLAST).max(0.).powi(3))
}

pub(super) fn sweeps(t: f32, x: f32, width: f32) -> [Option<Sweep>; 2] {
    if !(LAND..LAND + BLAST).contains(&t) {
        return [None; 2];
    }
    // Sweep from the crater to both advancing fronts. Repainting an
    // already cleared bin ejects no powder in the snow simulation.
    [-1., 1.].map(|side| {
        Some(Sweep {
            from: x,
            to: (x + side * radius(t - LAND)).clamp(0., width),
            radius: 11.,
            remaining: 0.,
            spray: side * 200.,
        })
    })
}

pub(super) fn behind(c: &mut Ink, t: f32, pose: Pose, stage: Stage, top: f32) {
    let stored = charge(t);
    if stored > 0. {
        c.glow((0., -17.), 29., BLUE, stored);
        c.glow(HAMMER, 10. + 10. * stored, CYAN, stored);
        if t < LAUNCH {
            gather(c, t, stored);
        } else {
            // Keep the takeoff ripple below the climbing hero.
            let since = t - LAUNCH;
            if since < TAKEOFF {
                let v = since / TAKEOFF;
                let r = 10. + 40. * v;
                c.ring((0., pose.lift - 2.), (r, r * 0.22), 2., CYAN, 1. - v);
            }
            for i in 0..2 {
                let a = t * 13. + i as f32 * PI;
                let end = (HAMMER.0 + a.cos() * 12., HAMMER.1 + a.sin() * 9.);
                arc(c, end, HAMMER, a, CYAN, 0.96);
                let trail = if t > LAND - (LAND - LAUNCH) * (1. - DIVE) {
                    (-8. + a.sin() * 7., -52.)
                } else {
                    (-42. - 7. * a.cos(), -16. + a.sin() * 9.)
                };
                arc(c, (-7., -19.), trail, t + i as f32, BLUE, 0.88);
            }
        }
    }
    if pose.attack > 0. {
        // The hero turns and walks away during the afterglow. Use screen
        // coordinates here so neither motion nor mirroring drags the crater.
        let mut impact = Ink {
            origin: c.origin + point(px(pose.target - pose.x), px(top + stage.height)),
            dir: 1.,
            alpha: c.alpha,
            light: c.light,
            window: c.window,
        };
        discharge(&mut impact, t - LAND, pose, stage);
    }
}

fn gather(c: &mut Ink, t: f32, stored: f32) {
    let (x, y) = HAMMER;
    for i in 0..4 {
        let phase = ((t - BRACE) * 2.2 + i as f32 * 0.25).fract();
        let a = -PI + (i as f32 + 0.5) * PI / 4. + 0.12 * (t * 9.).sin();
        let r = (66. - 54. * phase) * (0.6 + 0.4 * stored);
        let tip = (x + r * a.cos(), y + r * a.sin());
        let energy = stored.sqrt() * (PI * phase).sin();
        arc(c, tip, HAMMER, t + i as f32, CYAN, energy);
        c.dot(tip, 1.6, WHITE, energy);
    }
    for i in 0..2 {
        let v = ((t - BRACE) * 1.8 + i as f32 * 0.5).fract();
        let r = 4. + 31. * (1. - v) * (1. - 0.65 * stored);
        let center = (x * v, -18. - 14. * v);
        c.ring(center, (r, r * 0.72), 1.4, CYAN, stored * (PI * v).sin());
    }
}

fn discharge(c: &mut Ink, age: f32, pose: Pose, stage: Stage) {
    let power = pose.attack;
    let flash = 1. - ease(age / 0.32);
    if flash > 0. {
        let sky = -stage.height;
        for (i, color) in [0xf46771, 0xffaa5e, 0xffec76, 0x6bffab, CYAN, 0x876cff]
            .into_iter()
            .enumerate()
        {
            let x = (i as f32 - 2.5) * 3.;
            c.line(&[(x, sky), (x, 0.)], 3., color, flash * 0.3);
        }
        let bolt: [Pt; 33] = std::array::from_fn(|i| {
            let v = i as f32 / 32.;
            let phase = i as f32 * 7.6 + (age * 22.).floor();
            (
                (phase.sin() * 13. + (phase * 4.).cos() * 7.) * (PI * v).sin(),
                sky * (1. - v),
            )
        });
        for (width, color, alpha) in [(13., BLUE, 0.22), (6., CYAN, 0.8), (2.8, WHITE, 1.)] {
            c.line(&bolt, width, color, flash * alpha);
        }
        for i in [10, 21] {
            arc(
                c,
                bolt[i],
                (-bolt[i].0 * 2., bolt[i + 5].1),
                age + i as f32,
                CYAN,
                flash,
            );
        }
        c.glow((0., -6.), 46., CYAN, flash);
    }

    let r = radius(age);
    let dome: [Pt; 33] = std::array::from_fn(|i| {
        let a = PI * i as f32 / 32.;
        (r * a.cos(), -r * 0.58 * a.sin())
    });
    c.shape(&dome, BLUE, CYAN, power * 0.15);
    c.line(&dome, 5., BLUE, power * 0.45);
    c.line(&dome, 1.6, WHITE, power);
    for side in [-1., 1.] {
        let room = if side < 0. {
            pose.target - stage.left
        } else {
            stage.right - pose.target
        };
        let reach = r.min((room - 2.).max(0.));
        let path: [Pt; 25] = std::array::from_fn(|i| {
            let v = i as f32 / 24.;
            let spark = (i as f32 * 17.5 + (age * 20.).floor() * side).sin();
            (side * reach * v, -6. + 4. * spark)
        });
        c.line(&path, 4., BLUE, power * 0.65);
        c.line(&path, 2., CYAN, power);
        c.line(&path, 0.8, WHITE, power);
        c.glow(path[24], 9., CYAN, power);
    }
}

pub(super) fn foreground(c: &mut Ink, t: f32) {
    let stored = charge(t);
    if stored > 0.2 {
        for x in [-3., 1.5] {
            c.glow((x, -27.8), 4., CYAN, stored);
            c.tile((x - 1., -28.5), (2., 1.5), 0., WHITE, stored);
        }
        let peak = 1. - ease((t - LAUNCH).abs() / 0.16);
        c.glow(HAMMER, 16., WHITE, peak);
        c.dot(HAMMER, 2. + 5. * peak, WHITE, peak);
        c.line(&[(-10., -32.), (32., -32.)], 1.2, WHITE, peak);
    }
    if planted(t) {
        // A short curved afterimage connects the raised and grounded frames.
        let swing = 1. - ease((t - LAND) / 0.18);
        if swing > 0. {
            let trace: [Pt; 17] = std::array::from_fn(|i| {
                let v = i as f32 / 16.;
                (
                    -HAMMER.0 * (1. - v) - 13. * (PI * v).sin(),
                    HAMMER.1 + 29. * v,
                )
            });
            c.line(&trace, 5., BLUE, 0.52 * swing);
            c.line(&trace, 1.5, WHITE, swing);
        }
        // Drive the grip from the gauntlet down to a grounded steel head.
        let grip = [(5., -18.), (0., -4.)];
        c.line(&grip, 4., INK, 1.);
        c.line(&grip, 2., 0x9d673b, 1.);
        c.tile((2., -19.), (6., 5.), 1., 0x8a99ad, 1.);
        c.tile((-6., -7.), (12., 7.), 1., INK, 1.);
        c.tile((-5., -6.), (10., 5.), 0.5, 0x8a99ad, 1.);
        c.tile((-5., -6.), (10., 2.), 0., WHITE, 1.);
        c.glow((0., -3.), 15., CYAN, slam(t));
        c.line(&[(-13., -1.), (13., -1.)], 1.8, WHITE, slam(t));
    }
}
