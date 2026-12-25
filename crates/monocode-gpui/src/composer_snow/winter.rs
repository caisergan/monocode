//! Contact with the top of the snowbank. Sweep the entire interval since
//! the previous frame so fast skates and beams never skip bins.
use super::{Chunk, ComposerSnow, MAX_CHUNKS, SnowSimulation};

pub(super) mod paint;

#[derive(Clone, Copy)]
pub(crate) struct Sweep {
    pub from: f32,
    pub to: f32,
    pub radius: f32,
    pub remaining: f32,
    /// Signed ejection velocity. Heat evaporates snow instead.
    pub spray: f32,
}

impl ComposerSnow {
    #[cfg(test)]
    pub(crate) fn assert_radial_clearance(
        width: f32,
        center: f32,
        sweeps: impl Iterator<Item = Sweep>,
    ) {
        let mut sim = SnowSimulation::new(5, 12.);
        sim.ensure_width(width);
        sim.drift.clone_from(&sim.cap);
        for sweep in sweeps {
            sim.clear_path(sweep);
            assert!(
                sim.drift
                    .iter()
                    .zip(&sim.cap)
                    .all(|(h, cap)| *h >= 0. && h <= cap)
            );
        }
        for side in [-1., 1.] {
            assert_eq!(sim.drift_at(center + side * 48.), 0.);
            assert!(
                sim.chunks
                    .iter()
                    .any(|chunk| chunk.vx * side > 0. && chunk.vy < 0.)
            );
        }
    }

    pub(crate) fn contact(
        &self,
        x: f32,
        target: f32,
        opponent: Option<f32>,
        sweeps: impl Iterator<Item = Sweep>,
    ) -> (f32, f32, f32) {
        let Ok(mut engine) = self.engine.lock() else {
            return (0., 0., 0.);
        };
        let sim = &mut engine.sim;
        let depth = sim.drift_at(target);
        for sweep in sweeps {
            sim.clear_path(sweep);
        }
        (
            sim.drift_at(x),
            depth,
            opponent.map_or(0., |vx| sim.drift_at(vx)),
        )
    }
}

impl SnowSimulation {
    fn clear_path(&mut self, sweep: Sweep) {
        let dx = self.bin_w();
        let left = sweep.from.min(sweep.to);
        let right = sweep.from.max(sweep.to);
        let mut area = 0.;
        for (i, h) in self.drift.iter_mut().enumerate() {
            let x = i as f32 * dx;
            let distance = (left - x).max(x - right).max(0.);
            if distance >= sweep.radius {
                continue;
            }
            let edge = (distance / sweep.radius).powi(2);
            let floor = sweep.remaining + edge * self.cap[i];
            let removed = (*h - floor).max(0.);
            area += removed * dx;
            *h -= removed;
        }
        if sweep.spray == 0. || area < 0.2 {
            return;
        }
        let count = ((area / 5.).ceil() as usize)
            .min(7)
            .min(MAX_CHUNKS.saturating_sub(self.chunks.len()));
        for _ in 0..count {
            self.chunks.push(Chunk {
                x: sweep.to + self.rng.range(-3., 3.),
                y: -sweep.remaining,
                vx: sweep.spray * self.rng.range(0.3, 1.1),
                vy: -self.rng.range(48., 145.),
                radius: self.rng.range(0.6, 1.6),
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fast_pass_cuts_every_crossed_bin_and_only_sprays_displaced_powder() {
        let mut sim = SnowSimulation::new(5, 12.);
        for width in [240., 300., 680., 1800., 2400.] {
            sim.ensure_width(width);
            sim.drift.clone_from(&sim.cap);
            sim.chunks.clear();
            let pass = Sweep {
                from: width - 30.,
                to: 30.,
                radius: 10.,
                remaining: 0.5,
                spray: 120.,
            };
            sim.clear_path(Sweep { spray: 0., ..pass });
            assert!(sim.chunks.is_empty());
            sim.clear_path(pass);
            assert!(sim.chunks.is_empty());
            for (i, h) in sim.drift.iter().enumerate() {
                let x = i as f32 * sim.bin_w();
                if (30.0..=width - 30.).contains(&x) {
                    assert!(*h <= 0.501);
                }
                if x < 20. || x > width - 20. {
                    assert_eq!(*h, sim.cap[i]);
                }
            }
            sim.drift.clone_from(&sim.cap);
            sim.clear_path(pass);
            assert!(!sim.chunks.is_empty());
            assert!(
                sim.drift
                    .iter()
                    .zip(&sim.cap)
                    .all(|(h, cap)| *h >= 0. && h <= cap)
            );
        }
    }
}
