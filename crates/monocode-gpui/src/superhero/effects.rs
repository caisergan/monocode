use super::{
    Power,
    choreography::{Frame, LAND, LAUNCH, Pose, Stage, ease},
    paint::{INK, Ink, Pt, WHITE},
    traversal::{HAND, HOOK_INSET},
};
use std::f32::consts::TAU;

pub(super) fn beam(c: &mut Ink, a: Pt, b: Pt, color: u32, strength: f32) {
    for (w, ink, alpha) in [(6., color, 0.14), (2.5, color, 0.8), (0.9, WHITE, 0.92)] {
        c.line(&[a, b], w, ink, strength * alpha);
    }
}

pub(super) fn arc(c: &mut Ink, a: Pt, b: Pt, t: f32, color: u32, strength: f32) {
    let path: [Pt; 17] = std::array::from_fn(|i| {
        let u = i as f32 / 16.;
        let jitter = (i as f32 * 37.7 + (t * 15.).floor() * 11.).sin() * 4. * u * (1. - u);
        (
            a.0 + (b.0 - a.0) * u + jitter * 7.,
            a.1 + (b.1 - a.1) * u + jitter * 4.,
        )
    });
    c.line(&path, 4., color, strength * 0.28);
    c.line(&path, 1.6, color, strength);
    c.line(&path, 0.7, WHITE, strength);
}

pub(super) fn steam(c: &mut Ink, (x, y): Pt, t: f32, alpha: f32) {
    let mist = if c.light { 0x65819c } else { 0xe6f8ff };
    for i in 0..10 {
        let u = (i as f32 * 0.31 + t * 1.5).fract();
        let dx = (i as f32 * 4. + u * 6.).sin() * 4. - u * 15.;
        c.dot(
            (x + dx, y - 3. - u * 24.),
            1.5 + u * 3.,
            mist,
            (1. - u) * alpha * 0.5,
        );
    }
}

pub(super) fn behind(
    c: &mut Ink,
    frame: Frame,
    pose: Pose,
    target: Pt,
    (center, top): Pt,
    stage: Stage,
) {
    let h = frame.hero;
    let t = frame.time;
    let air = pose.flight;
    let hit = pose.attack;
    let (x, y) = target;
    let glow = h.glow;
    let pulse = (t * 8.).sin();
    let energy = 0.34 + 0.66 * air.max(hit);
    let edge = if c.light { h.shade } else { h.glow };
    match h.power {
        Power::Heat => {
            for i in 0..3 {
                let u = (t * 1.7 + i as f32 / 3.).fract();
                c.ring(
                    (-19. - u * 40., -20.),
                    (4. + u * 7., 8. + u * 23.),
                    1.4,
                    if c.light { h.primary } else { WHITE },
                    energy * (1. - u) * 0.85,
                );
            }
        }
        Power::Surge => {
            let speed = if (LAUNCH..LAND).contains(&t) {
                1.
            } else {
                energy
            };
            for i in 0..3 {
                let z = i as f32;
                arc(
                    c,
                    (0., -3. - 7. * z),
                    (-54. - z * 11., -2. - 6. * z),
                    t + z,
                    if i == 1 { 0xffd973 } else { glow },
                    speed * 0.78,
                );
            }
        }
        Power::Flame => {
            for i in 0..22 {
                let u = (t * 2.1 + i as f32 / 22.).fract();
                let pos = (
                    -6. - u * 50.,
                    -5. - air * 6. - u * (13. + 9. * (i as f32 * 6.8).sin()),
                );
                c.dot(pos, 6. * (1. - u) + 1., h.primary, energy * (1. - u) * 0.8);
                c.dot(pos, 3.5 * (1. - u), glow, energy * (1. - u));
            }
            c.glow((-4., -7.), 16., glow, energy);
        }
        Power::Rift => {
            let radius = 16. + 3. * pulse;
            let center = (23., -20.);
            c.glow(center, 26., h.primary, energy);
            for r in [radius, radius - 4.] {
                c.ring(center, (r * 0.54, r), 1., glow, energy);
            }
            for i in 0..8 {
                let a = t * 2. + i as f32 * TAU / 8.;
                let rune = |a: f32, r: f32| (center.0 + a.cos() * r * 0.54, center.1 + a.sin() * r);
                c.line(
                    &[
                        rune(a - 0.18, radius + 2.),
                        rune(a, radius + 5.),
                        rune(a + 0.18, radius + 2.),
                    ],
                    1.3,
                    glow,
                    energy,
                );
            }
            if hit > 0. {
                arc(c, (10., -20.), center, t, glow, hit);
                arc(c, center, target, t, h.primary, hit);
            }
        }
        Power::Thunder => super::thunder::behind(c, frame.time, pose, stage, top),
        Power::Magnet => {
            for i in 0..7 {
                let a = t * 3. + i as f32 * TAU / 7.;
                let (sx, sy) = (a.cos() * 22., -17. + a.sin() * 16.);
                let shard = [
                    (sx - 2., sy + 1.),
                    (sx + 3. * a.sin(), sy - 4.),
                    (sx + 2., sy + 2.),
                ];
                c.shape(&shard, WHITE, 0x66708a, energy);
                c.line(&shard[..2], 0.9, glow, energy);
            }
            for s in [-1., 1.] {
                let color = if s > 0. { h.primary } else { glow };
                c.ring((s * 11., -15.), (8. + pulse * 2., 19.), 1., color, energy);
                if hit > 0. {
                    let field: [Pt; 19] = std::array::from_fn(|i| {
                        let u = i as f32 / 18.;
                        (
                            s * 12. * (1. - u) + x * u + s * 70. * u * (1. - u),
                            -15. + (y + 15.) * u,
                        )
                    });
                    c.line(&field, 1.3, color, hit * 0.8);
                    for i in 0..4 {
                        let u = (1. - (t * 1.5 + i as f32 * 0.25).fract()) * 18.;
                        c.dot(field[u as usize], 1.8, color, hit);
                    }
                }
            }
        }
        Power::Shockwave => {
            for i in 0..4 {
                let u = (t * 1.6 + i as f32 * 0.25).fract();
                let center = if hit > 0. { target } else { (-20. * u, -14.) };
                c.ring(
                    center,
                    (6. + u * 32., 4. + u * (12. + air * 20.)),
                    1.6,
                    if i % 2 == 0 { h.primary } else { edge },
                    (1. - u) * energy,
                );
            }
        }
        Power::Grapple => {
            if let Some(x) = pose.hook {
                let hook = ((x - pose.x) * pose.dir, top + HOOK_INSET);
                c.line(&[HAND, hook], 2.1, INK, 0.9);
                c.line(&[HAND, hook], 0.8, glow, 1.);
                c.ring(hook, (3., 3.), 1.4, glow, 1.);
            }
            let signal_alpha = ease(pose.lift / 65.).max(1. - ease((t - LAND).abs() / 0.93));
            if signal_alpha > 0. {
                let signal = (center, top + 26.);
                c.shape(
                    &[
                        (center - 21., signal.1),
                        (center + 21., signal.1),
                        (center + 4., signal.1 + 65.),
                    ],
                    glow,
                    WHITE,
                    signal_alpha * 0.055,
                );
                c.glow(signal, 32., glow, signal_alpha);
                c.tile(
                    (center - 18., signal.1 - 10.),
                    (36., 20.),
                    10.,
                    glow,
                    signal_alpha * 0.38,
                );
                bat(c, signal, 0., 1.35, signal_alpha * 0.75);
            }
        }
        Power::Laser | Power::Shield => {}
        Power::Repulsor => {
            if pose.airborne() {
                for (x, y, scale) in [(-15., -16., 1.), (15., -18., 0.54), (-6., -12., 0.7)] {
                    let tail = (x - (24. + 6. * pulse) * scale, y + 3.);
                    c.glow((x, y), 11., glow, air);
                    c.line(&[(x, y), tail], 6., h.shade, air * 0.45);
                    beam(c, (x, y), tail, glow, air);
                }
            } else {
                c.glow((-3., -20.), 12., glow, 0.5 + hit * 0.5);
            }
        }
        Power::Tide if (LAUNCH..LAND).contains(&t) && pose.lift > 0.5 => {
            surf(c, pose.lift, t);
        }
        Power::Tide => {
            for i in 0..10 {
                let v = (t * 1.8 + i as f32 / 10.).fract();
                c.dot(
                    (
                        16. + 14. * v,
                        -12. - 45. * v * (1. - v) + (i as f32 * 2.).sin() * 5.,
                    ),
                    1.3,
                    glow,
                    energy * (1. - v),
                );
            }
            for i in 0..3 {
                let z = i as f32;
                let wave: [Pt; 20] = std::array::from_fn(|j| {
                    let u = j as f32 / 19.;
                    let crest = u * u * (13. + 3. * pulse);
                    (
                        -36. + u * 56. - z * 3.,
                        -2. - air * 5. - crest + 3. * (u * 9. - t * 9.).sin() - z * 2.,
                    )
                });
                c.line(
                    &wave,
                    3.2,
                    if i == 2 {
                        WHITE
                    } else if i == 1 {
                        glow
                    } else {
                        h.primary
                    },
                    energy * 0.82,
                );
                c.dot(wave[19], 2., WHITE, energy);
            }
        }
        Power::Prism => {
            c.glow((0., -18.), 26., h.primary, air * 0.75);
        }
        Power::Lasso => {
            let rope: [Pt; 41] = std::array::from_fn(|i| {
                let a = i as f32 * TAU / 40.;
                let r = 19. + pulse * 4.;
                (
                    r * a.cos(),
                    -15. + r * 0.5 * (a + t * 3.).sin() + 5. * (a * 2. + t * 4.).cos(),
                )
            });
            c.line(&rope, 3.6, h.primary, energy * 0.25);
            c.line(&rope, 1.4, glow, energy);
            if hit > 0. {
                let u = (t * 1.6).fract();
                let dome: [Pt; 21] = std::array::from_fn(|i| {
                    let a = i as f32 * TAU / 40.;
                    (x + (8. + u * 24.) * a.cos(), y - (8. + u * 24.) * a.sin())
                });
                c.shape(&dome, h.primary, glow, (1. - u) * hit * 0.22);
                c.line(&dome, 1.5, h.primary, (1. - u) * hit);
            }
        }
    }
}

/// Draw a filled wave all the way down to the rim, with a level break
/// under both boots and a trailing sheet of white water.
fn surf(c: &mut Ink, height: f32, t: f32) {
    let foam: [Pt; 33] = std::array::from_fn(|i| {
        let x = i as f32 * 2. - 46.;
        let slope = if x < 0. {
            (-x - 9.) / 37.
        } else {
            (x - 7.) / 11.
        };
        let fall = ease(slope);
        let ripple = (t * 14. + x * 0.34).sin() * 0.22 * fall * (1. - fall);
        (x, height * (fall + ripple))
    });
    c.shape(&foam, 0x44eaff, 0x077ac9, 0.92);
    let undertow = foam.map(|(x, y)| (x, y + 0.54 * (height - y)));
    c.line(&undertow, 1.4, 0x8df7ff, 0.85);
    c.line(&foam, 3.5, 0x12b9f5, 0.95);
    c.line(&foam, 1.7, WHITE, 1.);
    for i in 0..10 {
        let v = (t * 2. + i as f32 * 0.1).fract();
        let side = if i % 3 == 0 { 1. } else { -1. };
        let drop = (side * (9. + 17. * v), height * v * v - 32. * v * (1. - v));
        c.dot(
            drop,
            1.8 - v,
            if i % 2 == 0 { WHITE } else { 0x56dcff },
            1. - v,
        );
    }
}

pub(super) fn bat(c: &mut Ink, (x, y): Pt, angle: f32, scale: f32, alpha: f32) {
    let (sin, cos) = angle.sin_cos();
    let wings = [
        (-10., -3.),
        (-6., -4.),
        (-2., -2.),
        (-1.5, -4.),
        (0., -2.8),
        (1.5, -4.),
        (2., -2.),
        (6., -4.),
        (10., -3.),
        (7., -1.),
        (6., 2.),
        (3., 1.),
        (0., 4.),
        (-3., 1.),
        (-6., 2.),
        (-7., -1.),
        (-10., -3.),
    ]
    .map(|(u, v)| {
        (
            x + scale * (u * cos - v * sin),
            y + scale * (u * sin + v * cos),
        )
    });
    c.shape(&wings, 0x20283b, 0x080b10, alpha);
    c.line(&wings, 0.9, 0xffce69, alpha);
}

fn shield(c: &mut Ink, (x, y): Pt, angle: f32, alpha: f32) {
    for (r, color) in [
        (9., INK),
        (8.4, 0xd1243d),
        (6.7, WHITE),
        (5.3, 0xd1243d),
        (3.9, 0x184897),
    ] {
        c.dot((x, y), r, color, alpha);
    }
    let star: [Pt; 10] = std::array::from_fn(|i| {
        let a = angle + TAU * i as f32 / 10.;
        let r = if i % 2 == 0 { 3.6 } else { 1.6 };
        (x + a.cos() * r, y + a.sin() * r)
    });
    c.shape(&star, WHITE, 0xddefff, alpha);
    c.dot(
        (x + 6. * angle.cos(), y + 6. * angle.sin()),
        1.2,
        WHITE,
        alpha * 0.85,
    );
}

/// Project beams and weapons over the suit so the points of origin remain
/// visible even as the hero banks and aims across the pane.
pub(super) fn foreground(c: &mut Ink, frame: Frame, pose: Pose, target: Pt) {
    let h = frame.hero;
    let t = frame.time;
    let hit = pose.attack;
    let (x, y) = target;
    let glow = h.glow;
    if h.power == Power::Thunder {
        return super::thunder::foreground(c, t);
    }
    if hit <= 0. {
        return;
    }
    match h.power {
        Power::Heat => {
            let eyes = if pose.airborne() {
                [(4., -25.), (7., -25.)]
            } else {
                [(2., -27.), (5., -27.)]
            };
            for (eye, dx) in eyes.into_iter().zip([-1.5, 1.5]) {
                c.glow(eye, 5., 0xff273b, hit);
                beam(c, eye, (x + dx, y), 0xf51a39, hit);
            }
        }
        Power::Laser => {
            let source = (7., -26.);
            if t < LAND {
                // The short propulsion burst points back at the rim. Keep
                // the full visor flare and rings for the Sentinel duel.
                beam(c, source, target, h.primary, hit);
                c.glow(source, 8., h.primary, hit);
                c.ring(target, (8. + 9. * hit, 3.), 1.4, glow, hit);
                return;
            }
            c.glow(source, 10., h.primary, hit);
            c.line(&[source, target], 9., h.primary, hit * 0.22);
            c.line(&[source, target], 5., 0xef1537, hit);
            beam(c, source, target, glow, hit);
            for i in 0..3 {
                let v = (t * 2. + i as f32 / 3.).fract();
                c.ring(
                    (source.0 + (x - source.0) * v, source.1 + (y - source.1) * v),
                    (3. + v * 4., 10. + v * 5.),
                    1.2,
                    h.primary,
                    (1. - v) * hit,
                );
            }
        }
        Power::Repulsor => {
            let reactor = (-3., -20.);
            c.glow(reactor, 16., glow, hit);
            c.line(&[reactor, target], 12., 0x20bcff, 0.38 * hit);
            c.line(&[reactor, target], 6., glow, hit);
            c.line(&[reactor, target], 3., WHITE, hit);
            for (palm, dy) in [((-11., -15.), 7.), ((11., -17.), -7.)] {
                c.glow(palm, 8., glow, hit);
                beam(c, palm, (x, y + dy), 0x32dfff, hit);
            }
        }
        Power::Shield => {
            let returning = t > LAND + h.power.impact_delay();
            let arc_height = if returning { 26. } else { -38. };
            let disc = (
                11. + (x - 11.) * hit,
                -19. + (y + 19.) * hit + arc_height * hit * (1. - hit),
            );
            c.glow(disc, 13., glow, hit);
            shield(c, disc, t * 20., 1.);
            if hit > 0.84 {
                for i in 0..5 {
                    let a = TAU * i as f32 / 5.;
                    arc(
                        c,
                        disc,
                        (disc.0 + 21. * a.cos(), disc.1 + 20. * a.sin()),
                        t + i as f32,
                        0x4faaff,
                        hit,
                    );
                }
            }
            return;
        }
        Power::Shockwave => {
            let contact = 1. - ease((t - LAND - 0.5) / 0.42);
            let disc = (
                12. + (x - 12.) * hit,
                -20. + (y + 11. + 9. * contact) * hit - 22. * hit * (1. - hit),
            );
            shield(c, disc, t * 11., 1.);
        }
        Power::Grapple => {
            let projectile = (9. + (x - 9.) * hit, -18. + (y + 18.) * hit);
            bat(c, projectile, t * 15., 0.9, hit);
        }
        Power::Prism => {
            let fist = (12., -20.);
            let blade = [(x - 9., y), (x + 4., y - 18.), (x + 11., y), (x - 9., y)];
            c.glow(fist, 10., glow, hit);
            beam(c, fist, (x, y - 8.), glow, hit);
            c.shape(&blade[..3], glow, h.primary, 0.66 * hit);
            c.line(&blade, 1.4, glow, hit);
            c.line(&[blade[1], (x, y)], 1., WHITE, hit);
        }
        Power::Rift => c.glow((10., -20.), 9., glow, hit),
        _ => {}
    }
    c.glow(target, 13., glow, hit);
    for i in 0..6 {
        let u = (t * 3. + i as f32 / 6.).fract();
        let dx = (i as f32 * 2.4).cos() * u * 12.;
        c.dot((x + dx, y - 9. * u), 1.25, glow, hit * (1. - u));
    }
}
