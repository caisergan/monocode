//! Outbound motion in right-facing composer coordinates. The patrol handles
//! mirroring, obstacle clearance, the duel and the return trip for everyone.
use super::{
    Power,
    choreography::{Pose, Stage, ease},
    thunder,
};
use std::f32::consts::{FRAC_PI_2, PI, TAU};

const SWING: f32 = 0.16;
pub(super) const FOOTING: f32 = 34.;
pub(super) const RELEASE: f32 = 0.60;
pub(super) const HOOK_INSET: f32 = 8.;
pub(super) const HAND: (f32, f32) = (8., -21.);

fn leap(u: f32, start: f32, end: f32, height: f32) -> f32 {
    let s = ((u - start) / (end - start)).clamp(0., 1.);
    4. * s * (1. - s) * height
}

impl Pose {
    pub(super) fn traverse(
        &mut self,
        power: Power,
        stage: Stage,
        start: f32,
        end: f32,
        ceiling: f32,
        u: f32,
    ) {
        let left = stage.left + 32.;
        let right = stage.right - 32.;
        let arc = (PI * u).sin().max(0.);
        let wave = (TAU * u).sin();
        let air = ease(u * 7.) * ease((1. - u) * 7.);
        let (bank, altitude) = match power {
            Power::Shield | Power::Laser | Power::Tide | Power::Lasso => {
                self.rim(power, stage, start, end, u);
                return;
            }
            Power::Grapple => {
                self.grapple(stage, start, end, ceiling, u);
                return;
            }
            Power::Surge => {
                self.perimeter(start, end, left, right, ceiling, u);
                return;
            }
            Power::Heat => (0.32, arc),
            Power::Repulsor => (0.29, air * (0.73 + 0.2 * wave)),
            Power::Flame => (0.42, arc * (0.78 + 0.2 * (TAU * u * 3.).sin())),
            Power::Rift => (0.27, air * (0.62 + 0.08 * (u * TAU * 2.).sin())),
            Power::Thunder => (0.33, thunder::altitude(u)),
            Power::Magnet => (0.38, arc * (0.74 - 0.23 * wave)),
            Power::Shockwave => (0.46, arc * (0.86 + 0.12 * (u * 3. * TAU).cos())),
            Power::Prism => (0.24, air * (0.45 + 0.4 * ease((u - 0.3) * 5.))),
        };
        self.flight = air;
        self.lift = ceiling * altitude;
        let (turn, u) = if power == Power::Thunder {
            (0.58, thunder::horizontal(u))
        } else {
            (0.73, u)
        };
        let (a, b, t) = if u < bank {
            (start, right, u / bank)
        } else if u < turn {
            self.dir = -1.;
            (right, left, (u - bank) / (turn - bank))
        } else {
            (left, end, (u - turn) / (1. - turn))
        };
        self.x = a + (b - a) * ease(t);
        if matches!(power, Power::Heat | Power::Rift | Power::Magnet) {
            self.attack = ease((u - 0.39) * 15.) * ease((0.72 - u) * 12.);
        }
    }

    fn rim(&mut self, power: Power, stage: Stage, start: f32, end: f32, u: f32) {
        // Keep horizontal speed almost constant through each ballistic arc.
        let mut progress = 0.8 * u + 0.2 * ease(u);
        self.jump = match power {
            Power::Shield => leap(u, 0.10, 0.34, 38.) + leap(u, 0.58, 0.82, 38.),
            Power::Lasso => leap(u, 0.04, 0.46, 92.) + leap(u, 0.54, 0.96, 92.),
            Power::Laser => {
                // Face back into the burst as the recoil accelerates him forward.
                if (0.38..0.58).contains(&u) {
                    self.dir = -1.;
                    self.attack = ease((u - 0.38) / 0.04) * ease((0.54 - u) / 0.07);
                }
                progress = 0.82 * progress + 0.18 * ease((u - 0.38) / 0.30);
                leap(u, 0.38, 0.76, 42.)
            }
            Power::Tide => 0.,
            _ => unreachable!("only rim patrols use this path"),
        };
        self.x = start + (end - start) * progress;
        // If the button occupies the landing between leaps, lengthen the
        // first stride and shorten the second by the same distance.
        if matches!(power, Power::Shield | Power::Lasso)
            && let Some(button) = stage.obstacle
        {
            let middle = (start + end) * 0.5;
            let extra = (button.right + FOOTING).min(end).max(middle) - middle;
            self.x += extra * (1. - (2. * progress - 1.).abs());
        }
        self.lift = if power == Power::Tide {
            (19. + 9. * (3. * TAU * u).sin()) * ease(u / 0.12) * ease((1. - u) / 0.12)
        } else {
            self.jump
        };
    }

    fn grapple(&mut self, stage: Stage, start: f32, end: f32, ceiling: f32, u: f32) {
        // Measure the cable from the actual sprite hand to the fixed hook.
        // The reel ends directly below the pivot. Swing on a fixed radius
        // from the bottom of the arc until the cape reaches the top margin.
        let drop = stage.height - HOOK_INSET + HAND.1;
        // Reel past the button before swinging so it cannot shorten the
        // cable in the middle of an arc in a shallow pane.
        let clearance = stage.obstacle.map_or(0., |o| o.height + 6.);
        let length = (drop * 0.74)
            .min((end - start) * 0.85)
            .min(drop - clearance)
            .max(drop - ceiling);
        let angle = ((drop - ceiling) / length).clamp(0., 1.).acos();
        let hook = start + HAND.0;
        if u < RELEASE {
            self.hook = Some(hook);
        }
        if u < SWING {
            self.x = start;
            self.lift = (drop - length) * ease(u / SWING);
        } else if u < RELEASE {
            let phase = (u - SWING) / (RELEASE - SWING);
            let theta = angle * (phase * FRAC_PI_2).sin();
            self.x = start + length * theta.sin();
            self.lift = drop - length * theta.cos();
        } else {
            let glide = ease((u - RELEASE) / (1. - RELEASE));
            let release_x = start + length * angle.sin();
            self.x = release_x + (end - release_x) * glide;
            self.lift = ceiling * (1. - glide);
        }
    }

    fn perimeter(&mut self, start: f32, end: f32, left: f32, right: f32, ceiling: f32, u: f32) {
        // The speedster changes surfaces at the corners, never cutting
        // diagonally through the transcript between the wall and the rim.
        (self.x, self.lift) = if u < 0.18 {
            (start + (right - start) * u / 0.18, 0.)
        } else if u < 0.33 {
            (right, ceiling * (u - 0.18) / 0.15)
        } else if u < 0.62 {
            self.dir = -1.;
            (right - (right - left) * (u - 0.33) / 0.29, ceiling)
        } else if u < 0.77 {
            self.dir = -1.;
            (left, ceiling * (0.77 - u) / 0.15)
        } else {
            (left + (end - left) * (u - 0.77) / 0.23, 0.)
        };
    }
}
