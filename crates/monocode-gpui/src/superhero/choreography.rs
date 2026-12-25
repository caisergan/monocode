use super::{Filter, Hero, Power, thunder};
use std::f32::consts::{PI, TAU};

pub(super) const LAUNCH: f32 = 2.35;
pub(super) const LAND: f32 = 5.8;
pub(super) const END: f32 = 9.2;

pub(super) fn ease(x: f32) -> f32 {
    let t = x.clamp(0., 1.);
    t * t * (3. - 2. * t)
}

#[derive(Clone, Copy)]
pub(crate) struct Obstacle {
    pub left: f32,
    pub right: f32,
    pub height: f32,
}

/// All positions are relative to the top left of the actual composer box.
/// The pane may extend well beyond the centered composer on either side.
#[derive(Clone, Copy)]
pub(crate) struct Stage {
    pub width: f32,
    pub left: f32,
    pub right: f32,
    pub height: f32,
    pub obstacle: Option<Obstacle>,
}

#[derive(Clone, Copy)]
pub(crate) struct Frame {
    pub(super) hero: Hero,
    pub(super) time: f32,
    pub(super) opacity: f32,
    pub(super) quote: &'static str,
    snow: bool,
    mirror: bool,
    previous: f32,
}

#[derive(Clone, Copy)]
pub(super) struct Pose {
    pub x: f32,
    pub lift: f32,
    pub dir: f32,
    pub flight: f32,
    pub attack: f32,
    pub target: f32,
    pub jump: f32,
}

impl Pose {
    pub fn airborne(self) -> bool {
        self.flight > 0.15 || self.jump > 8.
    }
}

impl Frame {
    pub(super) fn tower(self, width: f32) -> Option<f32> {
        crate::composer_snow::tower_home(width).filter(|_| self.snow)
    }

    pub(super) fn bay_light(self) -> f32 {
        let distance = self.time.min(END - self.time);
        ease(1. - distance / 0.85)
    }

    pub(super) fn pose(self, stage: Stage, time: f32) -> Pose {
        let w = stage.width;
        let p = self.hero.power;
        let u = ((time - LAUNCH) / (LAND - LAUNCH)).clamp(0., 1.);
        let tower = self.tower(w);
        let home = tower.unwrap_or(24.);
        let start = home + (w - home - 24.) * 0.2;
        let end = w - 24.;
        let mirror = self.mirror && tower.is_none();
        let (start, end, brace) = if p == Power::Thunder {
            thunder::pads(stage, home, start, mirror)
        } else {
            (start, end, LAUNCH)
        };
        let mut x = home + (start - home) * ease(time / brace);
        let mut lift = 0.;
        let mut dir = 1.;
        let ceiling = (stage.height - 54.).max(0.);
        let flight = ease(u * 7.) * ease((1. - u) * 7.);
        let mut attack = 0.;
        if time >= LAND {
            let elapsed = time - LAND;
            // Leave enough room for the counterattack and ricochet before
            // walking back. Each duel finishes at the same patrol deadline.
            let hold = match p {
                Power::Thunder => thunder::HOLD,
                Power::Surge => 0.18,
                Power::Heat | Power::Prism | Power::Shield | Power::Repulsor => 1.05,
                _ => 0.74,
            };
            let v = ((elapsed - hold) / (END - LAND - hold)).clamp(0., 1.);
            let run = match p {
                // Blitz through the rival, then coast home over the powder.
                Power::Surge => 0.72 * ease((elapsed - hold) / 0.8) + 0.28 * ease(v),
                Power::Grapple | Power::Lasso => v + (v * TAU).sin() * 0.06,
                _ => ease(v),
            };
            x = end - (end - home) * run;
            dir = -1.;
            attack = match p {
                Power::Thunder => thunder::slam(time),
                Power::Shield => {
                    ease(elapsed / p.impact_delay())
                        * (1. - ease((elapsed - p.impact_delay()) / 0.42))
                }
                Power::Repulsor => {
                    ease((elapsed - 0.12) / 0.16) * (1. - ease((elapsed - 0.72) / 0.28))
                }
                Power::Surge => ease(elapsed / 0.2) * ease((1. - v) * 9.),
                _ => ease(elapsed / p.impact_delay().min(0.26)) * ease((1. - v) * 9.),
            };
        } else if time > LAUNCH {
            // Launch, bank at the pane edge, then return to the rim.
            let left = stage.left + 32.;
            let right = stage.right - 32.;
            let arc = (PI * u).sin().max(0.);
            let wave = (TAU * u).sin();
            let (bank, altitude) = match p {
                Power::Heat => (0.32, arc),
                Power::Repulsor => (0.29, flight * (0.73 + 0.2 * wave)),
                Power::Shield => (0.36, arc * (0.74 + 0.16 * wave)),
                Power::Surge => (0.19, ease((u - 0.15) * 7.) * ease((0.8 - u) * 6.)),
                Power::Flame => (0.42, arc * (0.78 + 0.2 * (TAU * u * 3.).sin())),
                Power::Rift => (0.27, flight * (0.62 + 0.08 * (u * TAU * 2.).sin())),
                Power::Thunder => (0.33, thunder::altitude(u)),
                Power::Magnet => (0.38, arc * (0.74 - 0.23 * wave)),
                Power::Shockwave => (0.46, arc * (0.86 + 0.12 * (u * 3. * TAU).cos())),
                Power::Grapple => (0.3, arc * (0.52 + 0.4 * wave.abs())),
                Power::Laser => (0.25, arc * (0.5 + 0.44 * (u * 3. * PI).sin().abs())),
                Power::Tide => (0.4, arc * (0.64 + 0.3 * (u * TAU * 2.).sin())),
                Power::Prism => (0.24, flight * (0.45 + 0.4 * ease((u - 0.3) * 5.))),
                Power::Lasso => (0.33, arc * arc),
            };
            lift = ceiling * altitude;
            let turn = match p {
                Power::Thunder => 0.58,
                Power::Surge => 0.8,
                _ => 0.73,
            };
            // Finish the horizontal lap before Thor starts his vertical dive.
            let u = if p == Power::Thunder {
                thunder::horizontal(u)
            } else {
                u
            };
            let (a, b, t) = if u < bank {
                (start, right, u / bank)
            } else if u < turn {
                dir = -1.;
                (right, left, (u - bank) / (turn - bank))
            } else {
                (left, end, (u - turn) / (1. - turn))
            };
            x = a + (b - a) * ease(t);
            if matches!(p, Power::Heat | Power::Rift | Power::Magnet | Power::Laser) {
                attack = ease((u - 0.39) * 15.) * ease((0.72 - u) * 12.);
            }
        }
        let mut target = if p == Power::Thunder {
            end
        } else if time < LAND {
            20. + (w - 40.) * ease((u - 0.4) / 0.32)
        } else {
            let reach = match p {
                Power::Surge | Power::Flame => 0.,
                Power::Lasso | Power::Grapple => 24. + 32. * (time * 5.).sin().abs(),
                Power::Heat | Power::Rift => 40.,
                Power::Laser => 75.,
                Power::Repulsor | Power::Shield => (w * 0.3).min(140.),
                Power::Shockwave => 26. + 40. * (((time - LAND) / (END - LAND)) * PI).sin(),
                _ => 22.,
            };
            x + reach * dir
        }
        .clamp(12., w - 12.);
        if mirror {
            x = w - x;
            target = w - target;
            dir = -dir;
        }
        x = x.clamp(stage.left + 20., stage.right - 20.);
        // Aim airborne beams at the moving impact point even as the
        // flight path crosses it. Keep the running pose facing forward.
        if flight > 0.15 && attack > 0. && matches!(p, Power::Heat | Power::Laser | Power::Rift) {
            dir = (target - x).signum();
        }
        let mut jump = 0.;
        if let Some(o) = stage.obstacle {
            let dist = (o.left - x).max(x - o.right);
            jump = (o.height + 6.) * ease((65. - dist) / 50.);
            lift = lift.max(jump);
        }
        Pose {
            x,
            lift: lift.min(ceiling),
            dir,
            flight,
            attack,
            target,
            jump,
        }
    }

    pub(super) fn sweep_start(self, stage: Stage) -> f32 {
        let old = self.pose(stage, self.previous);
        if old.attack > 0. {
            old.target
        } else {
            self.pose(stage, self.time).target
        }
    }

    pub(super) fn advanced(self) -> bool {
        self.time > self.previous
    }
}

pub(crate) struct Patrol {
    filter: Filter,
    seed: usize,
    ordinal: usize,
    time: f32,
    fade: f32,
    busy: bool,
    snow: bool,
    resting: bool,
}

impl Patrol {
    pub fn new(filter: Filter, seed: usize, busy: bool, snow: bool) -> Self {
        Self {
            filter,
            seed,
            ordinal: 0,
            time: 0.,
            fade: 1.,
            busy,
            snow,
            resting: !busy && !snow,
        }
    }

    pub fn configure(&mut self, filter: Filter, busy: bool, snow: bool) -> bool {
        if (self.filter, self.busy, self.snow) == (filter, busy, snow) {
            return false;
        }
        if filter != self.filter {
            *self = Self::new(filter, self.seed, busy, snow);
        } else {
            if self.resting && (busy || snow) {
                self.resting = false;
                self.time = 0.;
            }
            self.busy = busy;
            self.snow = snow;
            if busy {
                self.time = self.time.max(0.);
            }
            if self.time < 0. && !snow {
                self.resting = true;
            }
        }
        true
    }

    pub fn active(&self) -> bool {
        !self.resting
    }

    pub fn step(&mut self, dt: f32) -> Option<Frame> {
        if self.resting {
            return None;
        }
        let previous = self.time.max(0.);
        self.time += dt;
        if self.time < 0. {
            return None;
        }
        self.fade = (self.fade
            + if self.busy || self.snow {
                3. * dt
            } else {
                -3. * dt
            })
        .clamp(0., 1.);
        if self.time >= END || self.fade <= 0. {
            self.ordinal = self.ordinal.wrapping_add(1);
            self.time = if self.busy { 0. } else { -38. };
            self.fade = 1.;
            self.resting = !self.busy && !self.snow;
            return None;
        }
        let slot = self.seed.wrapping_add(self.ordinal);
        let hero = self.filter.pick(slot);
        // A full roster cycle is one visit per hero. A seeded starting
        // position must never skip a hero's first line.
        let visit = self.ordinal / self.filter.cycle_len();
        Some(Frame {
            hero,
            quote: hero.quotes[visit % hero.quotes.len()],
            snow: self.snow,
            // Both teams get a turn before switching departure sides.
            mirror: slot % 4 >= 2,
            opacity: ease(self.time * 4.) * ease((END - self.time) * 4.) * self.fade,
            time: self.time,
            previous,
        })
    }
}
