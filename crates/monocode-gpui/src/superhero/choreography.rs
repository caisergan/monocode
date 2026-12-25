use super::traversal::RELEASE;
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

#[derive(Clone, Copy, Default)]
pub(super) struct Pose {
    pub x: f32,
    pub lift: f32,
    pub dir: f32,
    pub flight: f32,
    pub attack: f32,
    pub target: f32,
    pub jump: f32,
    /// Fixed pane x of an attached grapple. Mirrored with the hand.
    pub hook: Option<f32>,
}

impl Pose {
    pub fn airborne(self) -> bool {
        self.flight > 0.15 || self.jump > 8.
    }
}

impl Power {
    pub(super) fn hold(self) -> f32 {
        match self {
            Power::Thunder => thunder::HOLD,
            Power::Surge => 0.18,
            Power::Heat | Power::Prism | Power::Shield | Power::Repulsor => 1.05,
            _ => 0.74,
        }
    }
}

impl Stage {
    fn mirrored(self) -> Self {
        Self {
            left: self.width - self.right,
            right: self.width - self.left,
            obstacle: self.obstacle.map(|o| Obstacle {
                left: self.width - o.right,
                right: self.width - o.left,
                ..o
            }),
            ..self
        }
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
        let ceiling = (stage.height - 54.).max(0.);
        let mut pose = Pose {
            x: home + (start - home) * ease(time / brace),
            dir: 1.,
            ..Pose::default()
        };
        if time >= LAND {
            let elapsed = time - LAND;
            // Leave enough room for the counterattack and ricochet before
            // walking back. Each duel finishes at the same patrol deadline.
            let hold = p.hold();
            let v = ((elapsed - hold) / (END - LAND - hold)).clamp(0., 1.);
            let run = match p {
                // Blitz through the rival, then coast home over the powder.
                Power::Surge => 0.72 * ease((elapsed - hold) / 0.8) + 0.28 * ease(v),
                Power::Grapple | Power::Lasso => v + (v * TAU).sin() * 0.06,
                _ => ease(v),
            };
            pose.x = end - (end - home) * run;
            pose.dir = -1.;
            pose.attack = match p {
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
        } else if time >= LAUNCH {
            let path = if mirror { stage.mirrored() } else { stage };
            pose.traverse(p, path, start, end, ceiling, u);
        }
        pose.target = if p == Power::Thunder {
            end
        } else if p == Power::Laser && time < LAND {
            pose.x - 46.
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
            pose.x + reach * pose.dir
        }
        .clamp(12., w - 12.);
        if mirror {
            pose.x = w - pose.x;
            pose.target = w - pose.target;
            pose.dir = -pose.dir;
            pose.hook = pose.hook.map(|hook| w - hook);
        }
        pose.x = pose.x.clamp(stage.left + 20., stage.right - 20.);
        // Aim airborne beams at the moving impact point even as the
        // flight path crosses it. Keep the running pose facing forward.
        if pose.flight > 0.15 && pose.attack > 0. && matches!(p, Power::Heat | Power::Rift) {
            pose.dir = (pose.target - pose.x).signum();
        }
        if let Some(o) = stage.obstacle {
            let past = if mirror {
                o.left - pose.x
            } else {
                pose.x - o.right
            };
            let dist = (o.left - pose.x).max(pose.x - o.right);
            let margin = if matches!(p, Power::Shield | Power::Lasso) {
                super::traversal::FOOTING
            } else {
                65.
            };
            let clearance = |d: f32| (o.height + 6.) * ease((margin - d) / (margin - 15.));
            if p == Power::Grapple && u >= RELEASE && time < LAND {
                // Stay high until clear. A late jump would make an untethered
                // glide gain height on approach to the transcript button.
                pose.lift = pose.lift.max(clearance(past));
            } else {
                pose.jump = pose.jump.max(clearance(dist));
                pose.lift = pose.lift.max(pose.jump);
            }
        }
        pose.lift = pose.lift.min(ceiling);
        pose.jump = pose.jump.min(ceiling);
        pose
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
