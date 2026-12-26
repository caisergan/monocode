//! Sprite space is centered on the feet. Ink mirrors the entire costume and
//! snaps both ends of each run to the same physical pixel grid.
use super::{
    Hero, Power,
    artwork::{self, GRID, HeroSprite},
    choreography::{LAND, LAUNCH, Pose, ease},
    paint::{INK, Ink, Pt, WHITE},
};

const UNIT: f32 = 1.5;
const SIDE: f32 = GRID as f32 * UNIT;

pub(super) fn rows(sprite: &HeroSprite, power: Power, pose: Pose, t: f32) -> &[&'static str; GRID] {
    if (power == Power::Repulsor && pose.attack > 0.)
        || (power == Power::Shield && (LAND..LAND + power.hold()).contains(&t))
    {
        return &sprite.run_a;
    }
    if power == Power::Thunder {
        if super::thunder::charge(t) > 0.2 {
            return &sprite.fly;
        }
        if super::thunder::planted(t) {
            return &sprite.run_a;
        }
    }
    let action = match power {
        Power::Tide | Power::Grapple => pose.lift > 0.5 && (LAUNCH..LAND).contains(&t),
        Power::Shield | Power::Lasso => pose.jump > 0.5,
        Power::Laser => (pose.attack > 0.25 && t < LAND + power.hold()) || pose.jump > 0.5,
        _ => false,
    };
    if pose.airborne() || action {
        return &sprite.fly;
    }
    let speed = if power == Power::Surge { 32. } else { 16. };
    if (t * speed).sin() >= 0. {
        &sprite.run_a
    } else {
        &sprite.run_b
    }
}

pub(super) fn body(c: &mut Ink, hero: Hero, pose: Pose, t: f32) {
    let sprite = artwork::sprite_for(hero.id);
    // Both captains carry the disc in the outermost sprite columns.
    let throwing = matches!(hero.power, Power::Shockwave | Power::Shield) && pose.attack > 0.;
    let columns = if throwing {
        let arm_y = if pose.airborne() { -21. } else { -19.5 };
        c.tile((4.5, arm_y), (7.5, 4.5), 1., INK, 1.);
        c.tile((4.5, arm_y), (4.5, 3.), 0., 0x1d4ed8, 1.);
        c.tile((9., arm_y), (3., 3.), 0., 0xe11d2e, 1.);
        if pose.airborne() && hero.power == Power::Shockwave {
            17
        } else {
            16
        }
    } else {
        GRID
    };
    let planted = hero.power == Power::Thunder && super::thunder::planted(t);
    let frame = rows(sprite, hero.power, pose, t);
    // The action frames have transparent padding under the boots. Keep
    // the feet aligned with the ballistic path or the surf crest.
    let padding = if matches!(
        hero.power,
        Power::Tide | Power::Shield | Power::Lasso | Power::Laser
    ) {
        frame
            .iter()
            .rev()
            .take_while(|row| row.bytes().all(|key| key == b'.'))
            .count()
    } else {
        0
    };
    for (y, row) in frame.iter().enumerate() {
        // Detach the carried hammer while the planted one is at his feet.
        let columns = if planted && (7..=14).contains(&y) {
            16
        } else {
            columns
        };
        row_pixels(c, y + padding, &row.as_bytes()[..columns], |key| {
            sprite.color(key)
        });
    }
}

pub(super) fn villain(c: &mut Ink, id: &str, hit: bool) {
    let sprite = artwork::villain_for(id);
    let rows = if hit { &sprite.hit } else { &sprite.idle };
    for (y, row) in rows.iter().enumerate() {
        row_pixels(c, y, row.as_bytes(), |key| sprite.color(key));
    }
}

fn row_pixels(c: &mut Ink, y: usize, row: &[u8], color_for: impl Fn(u8) -> Option<u32>) {
    let mut x = -SIDE / 2.;
    for run in row.chunk_by(|a, b| a == b) {
        let width = run.len() as f32 * UNIT;
        if run[0] != b'.'
            && let Some(color) = color_for(run[0])
        {
            c.tile((x, y as f32 * UNIT - SIDE), (width, UNIT), 0., color, 1.);
        }
        x += width;
    }
}

pub(super) fn costume(c: &mut Ink, hero: Hero, pose: Pose, t: f32) {
    let air = pose.flight.max((pose.jump / 24.).min(1.));
    let contrast = if c.light { INK } else { WHITE };
    c.glow((0., -18.), 23., contrast, if c.light { 0.34 } else { 0.53 });
    match hero.id {
        "superman" => cape(c, t, air, 0xe11d2e, 0x991b1b, false),
        "thor" => cape(c, t, air, 0xc82333, 0x8a1420, false),
        "doctor-doom" => cape(c, t, air, 0x1f8a4c, 0x125731, true),
        "magneto" => cape(c, t, air, 0x8b2ce0, 0x581c87, true),
        "batman" => {
            let spread = if pose.hook.is_some() { 0.24 } else { 1. };
            bat_cape(c, t, spread * ease(pose.lift / 18.));
        }
        "captain-america" => {
            let spread = air.max(1. - ease((t - LAND).abs() / 0.48));
            if spread > 0. {
                wings(c, t, spread);
            }
        }
        _ => {}
    }
}

fn cape(c: &mut Ink, t: f32, air: f32, bright: u32, shade: u32, cloak: bool) {
    // Waves propagate away from the fixed collar. The lower edge lags the
    // upper edge and flares out more for the two upright, hovering poses.
    let stream = air * if cloak { 0.42 } else { 1. };
    let edge = |u: f32, v: f32| {
        let phase = 7. * u - 8. * t - 1.2 * v;
        let wave = u * (2.6 * phase.sin() + 0.7 * (phase * 2.).sin());
        let reach = 14. + 19. * stream + if cloak { 5. } else { 0. };
        let drop = 9. - stream * 13.;
        (
            -4. - u * reach + v * (4. + 2. * u),
            -22. + u * drop + wave + v * (16. - stream * 5. - u * 4.),
        )
    };
    let cloth: [Pt; 26] = std::array::from_fn(|i| {
        if i <= 12 {
            edge(i as f32 / 12., 0.)
        } else {
            edge((25 - i) as f32 / 12., 1.)
        }
    });
    c.shape(&cloth, bright, shade, 1.);
    let fold: [Pt; 13] = std::array::from_fn(|i| edge(i as f32 / 12., 0.55));
    c.line(&fold, 1.5, shade, 0.68);
    c.line(&cloth[..13], 1., WHITE, 0.28);
    c.line(&cloth[13..], 1., INK, 0.55);
    if cloak {
        let hem = 2. * (t * 6.).sin();
        c.shape(
            &[
                (-6., -22.),
                (6., -22.),
                (12. + hem, -4.),
                (2., -7.),
                (-14. + hem, -3.),
            ],
            bright,
            shade,
            1.,
        );
    }
}

fn bat_cape(c: &mut Ink, t: f32, air: f32) {
    for s in [-1., 1.] {
        let span = 14. + 21. * air;
        let tip = -6. - 21. * air + 1.7 * (t * 7. + s).sin();
        let mut points = [(0., 0.); 23];
        points[0] = (s * 3., -23.);
        points[1] = (s * span * 0.58, -18. - 12. * air);
        // Four scallops across each half, from wing tip back to the spine.
        for i in 0..=20 {
            let u = i as f32 / 20.;
            let scallop = (u * 4. * std::f32::consts::PI).sin().abs();
            points[i + 2] = (
                s * span * (1. - u),
                tip * (1. - u) - 5. * u - (3. + 3. * air) * scallop,
            );
        }
        c.shape(&points, 0x1f2536, 0x0d1018, 1.);
        c.line(&points, 1., 0x424e6e, 0.95);
    }
}

fn wings(c: &mut Ink, t: f32, air: f32) {
    for s in [-1., 1.] {
        let span = 9. + 29. * air;
        let tip = -10. - air * (23. + 2. * (t * 5.).sin());
        let hinge = (s * span * 0.55, -14. - air * 12.);
        c.line(&[(s * 4., -20.), hinge, (s * span, tip)], 5., 0x344158, air);
        for i in (0..5).rev() {
            let u = i as f32 / 5.;
            let root = (s * (5. + 4. * air), -21. + u * 8.);
            let outer = (s * span * (1. - u * 0.38), tip + u * 18.);
            c.shape(
                &[
                    root,
                    outer,
                    (outer.0 - s * 6., outer.1 + 5.),
                    (root.0, root.1 + 4.),
                ],
                if i % 2 == 0 { 0xe9f2ff } else { 0xef3848 },
                if i % 2 == 0 { 0x7184a0 } else { 0x9b1830 },
                air,
            );
            c.line(&[root, outer], 0.8, WHITE, air * 0.8);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stride_jump_and_visor_attack_choose_the_intended_pose() {
        let mut pose = Pose {
            x: 0.,
            lift: 0.,
            dir: 1.,
            flight: 0.,
            attack: 0.,
            target: 0.,
            jump: 0.,
            hook: None,
        };
        let art = artwork::sprite_for("the-flash");
        assert_eq!(rows(art, Power::Surge, pose, 0.), &art.run_a);
        assert_eq!(rows(art, Power::Surge, pose, 0.15), &art.run_b);
        let art = artwork::sprite_for("cyclops");
        assert_eq!(rows(art, Power::Laser, pose, 0.15), &art.run_a);
        assert_eq!(rows(art, Power::Laser, pose, 0.3), &art.run_b);
        pose.attack = 0.26;
        assert_eq!(rows(art, Power::Laser, pose, 0.), &art.fly);
        pose.attack = 0.;
        pose.flight = 0.16;
        assert_eq!(rows(art, Power::Laser, pose, 0.), &art.fly);
        pose.flight = 0.;
        pose.jump = 9.;
        assert_eq!(rows(art, Power::Laser, pose, 0.), &art.fly);
    }
}
