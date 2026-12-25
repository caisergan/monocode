//! A duel is sampled from the patrol clock. Its position is fixed to the rim
//! even when the hero changes direction or runs through the opponent.
use super::{
    Power,
    choreography::{Frame, LAND, Pose, Stage, ease},
    effects::{arc, beam},
    paint::{INK, Ink, Pt, WHITE},
    sprite,
};
use gpui::{point, px};
use std::f32::consts::{PI, TAU};

impl Power {
    /// Time from landing to contact. The two opposing beams need a longer
    /// standoff than a thrown weapon. Thor discharges on the landing frame.
    pub(super) fn impact_delay(self) -> f32 {
        match self {
            Self::Thunder => 0.,
            Self::Heat | Self::Prism => 0.68,
            Self::Surge => 0.44,
            Self::Shield => 0.42,
            Self::Lasso | Self::Magnet => 0.38,
            Self::Repulsor => 0.28,
            Self::Shockwave | Self::Grapple | Self::Tide => 0.26,
            Self::Rift | Self::Laser => 0.2,
            Self::Flame => 0.12,
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct Clash {
    pub x: f32,
    pub dir: f32,
    pub alpha: f32,
    pub age: f32,
    rise: f32,
}

impl Frame {
    pub(super) fn clash(self, stage: Stage) -> Option<Clash> {
        let p = self.hero.power;
        let elapsed = self.time - LAND;
        let age = self.time - (LAND + p.impact_delay());
        if elapsed < -0.68 || age >= 0.68 {
            return None;
        }
        let arrival = ease((elapsed + 0.68) / 0.29);
        let landing = self.pose(stage, LAND);
        let dir = -landing.dir;
        let gap = match p {
            Power::Thunder | Power::Flame => 44.,
            Power::Shockwave | Power::Tide | Power::Lasso => 64.,
            _ => (stage.width * 0.32).min(148.),
        };
        let site = if p == Power::Surge {
            self.pose(stage, LAND + p.impact_delay()).x
        } else {
            landing.x - dir * gap
        };
        let left = if self.tower(stage.width).is_some() {
            112.
        } else {
            20.
        };
        let right = stage.width - 20.;
        let recoil = ease(age / 0.31);
        let x = (site - dir * 24. * recoil).clamp(left, right);
        let rise = 26. * (1. - arrival) + 10. * (recoil * PI).sin().max(0.);
        Some(Clash {
            x,
            dir,
            rise,
            age,
            alpha: arrival * (1. - ease((age - 0.35) / 0.33)),
        })
    }
}

impl Clash {
    pub(super) fn paint(self, c: &mut Ink, frame: Frame, pose: Pose, lift: f32, ground: f32) {
        let mut foe = Ink {
            origin: c.origin + point(px(self.x - pose.x), px(lift - ground)),
            dir: self.dir,
            alpha: c.alpha * self.alpha,
            light: c.light,
            window: c.window,
        };
        let id = frame.hero.villain;
        let hit = self.age >= 0.;
        foe.tile((-12., -1.), (24., 3.), 1.5, INK, 0.32);
        foe.origin.y -= px(self.rise);
        foe.glow((0., -18.), 24., if foe.light { INK } else { WHITE }, 0.55);
        // Flip the silhouette on alternating half turns during the tumble.
        if id == "reverse-flash" && hit && (self.age * 24.).cos() < 0. {
            foe.dir *= -1.;
        }
        sprite::villain(&mut foe, id, hit);
        if !hit {
            windup(&mut foe, id, frame.time);
        } else {
            let color = match frame.hero.power {
                Power::Shield | Power::Thunder => 0x70dfff,
                Power::Repulsor => 0x52e8ff,
                _ => frame.hero.primary,
            };
            burst(&mut foe, (0., -17.), self.age, color);
        }
    }

    /// Aim in the hero's local space. Return to the ordinary snow sweep
    /// after breaking through, keeping the counter-beam on the same point.
    pub(super) fn aim(self, c: &mut Ink, frame: Frame, pose: Pose, ground_y: f32, snow: Pt) -> Pt {
        let power = frame.hero.power;
        if frame.time < LAND || matches!(power, Power::Thunder | Power::Surge) {
            return snow;
        }
        let chest = ((self.x - pose.x) * pose.dir, ground_y - self.rise - 18.);
        if matches!(power, Power::Heat | Power::Prism) && self.age < 0. {
            return counter(c, frame, chest, self.age);
        }
        let slide = ease((self.age - 0.22) / 0.43);
        finisher(
            c,
            power,
            chest,
            frame.time,
            self.age,
            pose.attack * self.alpha,
        );
        (
            chest.0 + (snow.0 - chest.0) * slide,
            chest.1 + (snow.1 - chest.1) * slide,
        )
    }
}

fn windup(c: &mut Ink, id: &str, t: f32) {
    let pulse = 0.75 + 0.25 * (t * 14.).sin();
    match id {
        "thanos" => {
            let hand = (9., -16. - 9. * ease((t - LAND + 0.5) / 0.45));
            c.line(&[(8., -16.), hand], 6., 0xba7817, 1.);
            c.glow(hand, 14., 0xffb319, pulse);
            c.tile((hand.0 - 4., hand.1 - 3.), (8., 6.), 1.5, 0xf3bd43, 1.);
            for (i, color) in [0xe44355, 0x30e1ff, 0x44fd8a, 0xbe52ff]
                .into_iter()
                .enumerate()
            {
                c.dot((hand.0 - 3. + 2. * i as f32, hand.1 - 1.), 1., color, 1.);
            }
        }
        "reverse-flash" => {
            for i in 0..3 {
                let y = -5. - 8. * i as f32;
                arc(c, (-5., y), (-35., y - 6.), t + i as f32, 0xff153c, pulse);
            }
        }
        "sinestro" => c.glow((7., -15.), 13., 0xffdf32, pulse),
        "red-hulk" => {
            for i in 0..9 {
                let u = (t * 1.7 + i as f32 / 9.).fract();
                c.glow(
                    (15. * (i as f32 * 4.).cos(), -7. - u * 24.),
                    9.,
                    0xff630b,
                    1. - u,
                );
            }
        }
        "darkseid" | "ultron" | "black-manta" | "sentinel" | "doombot" => {
            let span = if id == "black-manta" { 8. } else { 3. };
            for x in [-2. - span, -2. + span] {
                c.glow((x, -29.), span + 3., 0xff092f, pulse);
                c.dot((x, -29.), 1., 0xff5858, pulse);
            }
            if id == "ultron" {
                c.glow((-2., -20.), 8., 0xff1236, pulse);
            }
        }
        _ => {}
    }
}

fn burst(c: &mut Ink, center: Pt, age: f32, color: u32) {
    let flash = 1. - ease(age / 0.27);
    let r = 5. + 26. * ease(age / 0.33);
    c.glow(center, 24., WHITE, flash);
    c.ring(center, (r, r), 2., color, flash);
    for i in 0..14 {
        let a = TAU * i as f32 / 14.;
        let u = (age * 2. - (i % 3) as f32 * 0.16).clamp(0., 1.);
        let at = |d: f32| {
            (
                center.0 + a.cos() * d,
                center.1 + a.sin() * d * 0.56 - 16. * u * u,
            )
        };
        let d = 4. + u * 30.;
        c.line(
            &[at(d), at(d + 5.)],
            1.5,
            if i % 2 == 0 { WHITE } else { color },
            1. - u,
        );
    }
}

fn counter(c: &mut Ink, frame: Frame, chest: Pt, age: f32) -> Pt {
    let t = frame.time;
    let omega = frame.hero.power == Power::Heat;
    let color = if omega { 0xff1729 } else { 0xffdb28 };
    let power = ease((t - LAND) / 0.13);
    let win = ease((age + 0.28) / 0.28);
    let push = 0.51 + 0.06 * (t * 31.).sin();
    let joint = (
        chest.0 * (push + (1. - push) * win),
        chest.1 - (1. - win) * 6.,
    );
    if omega {
        for side in [-1., 1.] {
            let eye = (chest.0 + 2. + side * 3., chest.1 - 11.);
            let corner = ((eye.0 + joint.0) * 0.5, eye.1 + side * 6.);
            let path = [
                eye,
                (corner.0, eye.1),
                corner,
                (joint.0 + 5., corner.1),
                joint,
            ];
            c.line(&path, 4., color, power * 0.46);
            c.line(&path, 1.8, color, power);
            c.line(&path, 0.7, WHITE, power);
        }
    } else {
        let fist = (chest.0 - 7., chest.1 + 3.);
        beam(c, fist, joint, color, power);
        arc(c, fist, joint, t, color, power);
    }
    c.glow(joint, 17., 0xffbd37, power);
    c.dot(joint, 3., WHITE, power);
    for i in 0..8 {
        let angle = i as f32 * TAU / 8. + t * 3.;
        let r = 5. + 14. * (t * 4. + i as f32 / 8.).fract();
        c.line(
            &[
                joint,
                (joint.0 + angle.cos() * r, joint.1 + angle.sin() * r),
            ],
            1.,
            0xffdf6d,
            power,
        );
    }
    joint
}

fn finisher(c: &mut Ink, power: Power, (x, y): Pt, t: f32, age: f32, alpha: f32) {
    match power {
        Power::Magnet => {
            for i in 0..7 {
                let v = (t * 1.9 + i as f32 / 7.).fract();
                let a = v * TAU + t * 5.;
                let sx = x * (1. - v) + a.cos() * 11.;
                let sy = y + a.sin() * 18. - v * 10.;
                c.shape(
                    &[(sx - 3., sy), (sx + 3., sy - 3.), (sx, sy + 3.)],
                    WHITE,
                    0x63457d,
                    alpha,
                );
            }
        }
        Power::Lasso => {
            let radius = 24. - 9. * ease((age + 0.35) / 0.35);
            c.line(&[(9., -16.), (x, y + 5.)], 2., 0xffce38, alpha);
            for dy in [-2., 3.] {
                c.ring((x, y + dy), (radius, 5.), 1.7, 0xffdc56, alpha);
            }
            c.glow((8., -17.), 16., WHITE, alpha * (1. - ease(age.abs() / 0.2)));
        }
        Power::Flame => {
            let r = 7. + 30. * ease((age + 0.1) / 0.35);
            let front = ease((age + 0.12) / 0.12);
            let plume = [(3., -17.), (x * front * 0.46, y + 5.), (x * front, y)];
            c.line(&plume, 10., 0xff5109, alpha * 0.6);
            c.line(&plume, 4., 0xffd428, alpha);
            c.glow((x, y), r, 0xff6817, alpha);
            c.ring((x, y), (r, r), 2., 0xffab24, alpha);
            for i in 0..12 {
                let u = (t * 2. + i as f32 / 12.).fract();
                c.dot(
                    (x + 15. * (i as f32 * 2.4).sin(), y + 12. - u * 42.),
                    3. - u * 2.,
                    0xff7821,
                    alpha * (1. - u),
                );
            }
        }
        Power::Tide => {
            let crest = x * ease((age + 0.26) / 0.26);
            let wave: [Pt; 18] = std::array::from_fn(|i| {
                let u = i as f32 / 17.;
                (u * crest, u * (y - 14.) + 5. * (u * 11. + t * 9.).sin())
            });
            c.line(&wave, 13., 0x09bfea, alpha * 0.75);
            c.line(&wave, 2., WHITE, alpha);
            for i in 0..7 {
                let a = (i as f32 / 7.) * PI;
                c.dot(
                    (crest + a.cos() * 14., y - 9. - a.sin() * 13.),
                    1.7,
                    WHITE,
                    alpha,
                );
            }
        }
        _ => {}
    }
}
