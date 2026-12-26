//! Winter snowfall, accumulating snowcap, crystalline corner rime, and
//! send-to-shake snow physics around the composer.
mod winter;
pub(crate) use winter::{Sweep, paint::tower_home};

use crate::{popover::AnchorSlot, theme};
use gpui::{
    Bounds, BoxShadow, Context, Corners, Entity, Hsla, Path, PathBuilder, Pixels, Point, Render,
    Window, canvas, div, fill, linear_color_stop, linear_gradient, point, prelude::*, px, rgb,
    size,
};
use std::{
    f32::consts::{PI, TAU},
    sync::{Arc, Mutex, OnceLock},
    time::Instant,
};

/// Reserve the drift and power effects even between patrols.
pub(crate) const SCENE_HEIGHT: f32 = 56.;
pub(crate) const STILL_HEIGHT: f32 = 16.;
const SKY_HEIGHT: f32 = 148.;
/// Extra height below `#composer-box` for falling shake chunks to fade out cleanly.
const CHUNK_FALL_SLACK: f32 = 28.;
/// Allow powder to fall outside the rim without shifting the ground or frost.
const SIDE_SLACK: f32 = 18.;
/// Composer outer border radius (`COMPOSER_RADIUS = 12`).
const COMPOSER_RADIUS: f32 = 12.;
/// Matches the shared pulse clock's 30fps tick.
const TICK_MS: f64 = 1000. / 30.;
/// Minimum starting frost intensity before snow fully accumulates.
const BASE_FROST: f32 = 0.30;
/// Balanced preset defaults matching the approved winter design.
const WIND_STRENGTH: f32 = 0.45;
const SNOW_INTENSITY: f32 = 0.60;
const MAX_CHUNKS: usize = 220;
const MIN_BINS: usize = 60;
const MAX_BINS: usize = 320;
const RIME_MAX_DEPTH: usize = 3;
const RIME_BL_REACH: f32 = 54.;
const RIME_BR_REACH: f32 = 44.;

#[derive(Clone, Copy, Debug)]
struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(if seed == 0 {
            0x9e37_79b9_7f4a_7c15
        } else {
            seed
        })
    }

    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn next_f32(&mut self) -> f32 {
        ((self.next_u64() >> 40) as f32) / ((1u32 << 24) as f32)
    }

    fn range(&mut self, lo: f32, hi: f32) -> f32 {
        lo + (hi - lo) * self.next_f32()
    }

    fn next_usize(&mut self, upper: usize) -> usize {
        if upper == 0 {
            0
        } else {
            (self.next_u64() as usize) % upper
        }
    }
}

#[derive(Clone, Debug)]
struct Noise1D {
    table: [f32; 256],
}

impl Noise1D {
    fn new(rng: &mut Rng) -> Self {
        let mut table = [0.0f32; 256];
        for entry in &mut table {
            *entry = rng.next_f32();
        }
        Self { table }
    }

    fn sample(&self, x: f32) -> f32 {
        let i = x.floor() as i32;
        let f = x - i as f32;
        let u = f * f * (3.0 - 2.0 * f);
        let a = self.table[(i & 255) as usize];
        let b = self.table[((i + 1) & 255) as usize];
        a + (b - a) * u
    }
}

fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    if (edge1 - edge0).abs() < f32::EPSILON {
        return if x >= edge1 { 1.0 } else { 0.0 };
    }
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Vertical offset from the composer's top edge down to its rounded outer
/// corner arc at horizontal offset `x_rel` in `[0, width]`.
fn corner_base_y(x_rel: f32, width: f32, radius: f32) -> f32 {
    let r = radius.min(width * 0.5).max(0.0);
    let dx = x_rel.min(width - x_rel);
    if dx >= r {
        0.0
    } else {
        let d = dx.max(0.0);
        r - (r * r - (r - d) * (r - d)).max(0.0).sqrt()
    }
}

/// Shared gusting wind field so all falling flakes drift coherently together.
fn wind_velocity(time: f32, y_rel: f32) -> f32 {
    let gust = 14.0
        + 10.0 * (time * 0.17).sin()
        + 7.0 * (time * 0.43 + 1.3).sin()
        + 4.0 * (time * 1.1 + 2.1 + y_rel * 0.01).sin();
    gust * WIND_STRENGTH * 1.4 - 5.0 * WIND_STRENGTH
}

fn bin_count_for_width(width: f32) -> usize {
    ((width / 4.0).round() as usize).clamp(MIN_BINS, MAX_BINS)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FlakeLayer {
    Far,
    Mid,
}

#[derive(Clone, Copy, Debug)]
struct Flake {
    layer: FlakeLayer,
    /// Horizontal position normalized to `[0, 1]` of the active sky width.
    x_norm: f32,
    /// Vertical position relative to the composer's top edge (`0.0 = top border`,
    /// negative = above the composer, positive = below the composer's top edge).
    y_rel: f32,
    radius: f32,
    vy: f32,
    alpha: f32,
    sway_amp: f32,
    sway_freq: f32,
    sway_phase: f32,
    drift_vx: f32,
    rotation: f32,
    spin: f32,
    variant: usize,
    tumble_freq: f32,
}

#[derive(Clone, Copy, Debug)]
struct OverhangLobe {
    /// Normalized position along composer width (`0.05..0.95`).
    u: f32,
    width: f32,
    depth: f32,
}

#[derive(Clone, Copy, Debug)]
struct FringeNeedle {
    /// Normalized position along inner top span.
    u: f32,
    angle: f32,
    scale: f32,
    side: f32,
}

#[derive(Clone, Copy, Debug)]
struct Chunk {
    /// Coordinates relative to composer top-left.
    x: f32,
    y: f32,
    vx: f32,
    vy: f32,
    radius: f32,
}

#[derive(Clone, Copy, Debug)]
struct Sparkle {
    bin: usize,
    y_offset: f32,
    age: f32,
    life: f32,
    size: f32,
}

#[derive(Clone, Copy, Debug)]
struct SkyGeometry {
    /// Width of the sky area (`backdrop.width` in empty session, `comp_width` in strip mode).
    sky_width: f32,
    /// Top of the sky relative to composer top edge (negative).
    sky_top_rel: f32,
    /// Bottom of the sky relative to composer top edge (positive in backdrop mode, `0` in strip mode).
    sky_bottom_rel: f32,
    /// Composer left edge in sky coordinates (`0` in strip mode).
    comp_left: f32,
    /// Composer width and height.
    comp_width: f32,
    comp_height: f32,
    /// True when painting inside the full empty-session backdrop behind the headline.
    full_backdrop: bool,
}

impl SkyGeometry {
    fn strip(comp_width: f32, comp_height: f32) -> Self {
        let comp_width = comp_width.max(220.0);
        let comp_height = comp_height.max(64.0);
        Self {
            sky_width: comp_width,
            sky_top_rel: -SKY_HEIGHT,
            sky_bottom_rel: 0.0,
            comp_left: 0.0,
            comp_width,
            comp_height,
            full_backdrop: false,
        }
    }

    fn backdrop(backdrop: Bounds<Pixels>, composer: Bounds<Pixels>) -> Self {
        let sky_width = backdrop.size.width.as_f32().max(220.0);
        let sky_height = backdrop.size.height.as_f32().max(SKY_HEIGHT);
        let comp_left = (composer.origin.x - backdrop.origin.x).as_f32();
        let comp_top = (composer.origin.y - backdrop.origin.y).as_f32().max(48.0);
        let comp_width = composer.size.width.as_f32().max(220.0);
        let comp_height = composer.size.height.as_f32().max(64.0);
        Self {
            sky_width,
            sky_top_rel: -comp_top,
            sky_bottom_rel: (sky_height - comp_top).max(comp_height + CHUNK_FALL_SLACK),
            comp_left,
            comp_width,
            comp_height,
            full_backdrop: true,
        }
    }
}

#[derive(Clone, Debug)]
struct SnowSimulation {
    rng: Rng,
    noise: Noise1D,
    noise_seed: f32,
    radius: f32,
    cap_width: f32,
    drift: Vec<f32>,
    cap: Vec<f32>,
    micro: Vec<f32>,
    lobes: Vec<OverhangLobe>,
    fringe: Vec<FringeNeedle>,
    flakes: Vec<Flake>,
    chunks: Vec<Chunk>,
    sparkles: Vec<Sparkle>,
    frost_intensity: f32,
    elapsed: f32,
}

impl SnowSimulation {
    fn new(seed: u64, radius: f32) -> Self {
        let mut rng = Rng::new(seed);
        let noise = Noise1D::new(&mut rng);
        let noise_seed = rng.next_f32() * 50.0;
        let initial_width = 680.0;
        let mut sim = Self {
            rng,
            noise,
            noise_seed,
            radius,
            cap_width: 0.0,
            drift: Vec::new(),
            cap: Vec::new(),
            micro: Vec::new(),
            lobes: Vec::new(),
            fringe: Vec::new(),
            flakes: Vec::with_capacity(64),
            chunks: Vec::new(),
            sparkles: Vec::new(),
            frost_intensity: 0.42,
            elapsed: 0.0,
        };
        sim.rebuild_cap(initial_width, false);
        sim.frost_intensity = sim.target_frost_intensity();
        let sky = SkyGeometry::strip(initial_width, 84.0);
        sim.sync_flakes(sky, true);
        sim
    }

    fn scatter_flakes(&mut self, sky: SkyGeometry) {
        self.flakes.clear();
        self.sync_flakes(sky, true);
    }

    /// Calm, pre-settled winter frame for `prefers-reduced-motion`: settled
    /// snowcap and corner rime only, with no flakes, glints, or falling chunks.
    fn settled(seed: u64, radius: f32) -> Self {
        let mut sim = Self::new(seed, radius);
        sim.flakes.clear();
        sim.chunks.clear();
        sim.sparkles.clear();
        for i in 0..sim.drift.len() {
            let w = 0.70 + 0.12 * sim.noise.sample(i as f32 * 0.31 + 9.0);
            sim.drift[i] = (sim.cap[i] * w).min(sim.cap[i]);
        }
        sim.frost_intensity = sim.target_frost_intensity();
        sim
    }

    fn rebuild_cap(&mut self, width: f32, preserve_fill: bool) {
        let width = width.max(120.0);
        let old_ratios: Vec<f32> = if preserve_fill && !self.drift.is_empty() {
            self.drift
                .iter()
                .zip(self.cap.iter())
                .map(|(&h, &c)| {
                    if c > 0.01 {
                        (h / c).clamp(0.0, 1.0)
                    } else {
                        0.0
                    }
                })
                .collect()
        } else {
            Vec::new()
        };

        let n = bin_count_for_width(width);
        let bin_w = width / (n - 1) as f32;
        self.cap_width = width;
        self.cap.clear();
        self.drift.clear();
        self.micro.clear();
        self.cap.reserve(n);
        self.drift.reserve(n);
        self.micro.reserve(n);

        let s = self.noise_seed;
        for i in 0..n {
            let u = i as f32 / (n - 1) as f32;
            let dx = (i.min(n - 1 - i) as f32) * bin_w;
            let env = smoothstep(0.0, self.radius * 2.4, dx);
            let cap_h = (7.0
                + 7.0 * self.noise.sample(u * 5.0 + s)
                + 2.0 * self.noise.sample(u * 19.0 + s * 2.0))
                * env;
            let fill_ratio = if !old_ratios.is_empty() {
                let pos = u * (old_ratios.len() - 1) as f32;
                let lo = pos.floor() as usize;
                let hi = (lo + 1).min(old_ratios.len() - 1);
                lerp(old_ratios[lo], old_ratios[hi], pos - lo as f32)
            } else {
                0.55 + 0.20 * self.noise.sample(u * 13.0 + s + 5.0)
            };
            self.cap.push(cap_h);
            self.drift.push((cap_h * fill_ratio).min(cap_h));
            self.micro
                .push(self.noise.sample(i as f32 * 0.9 + s * 3.0) * 2.0 - 1.0);
        }

        // Deterministic lobes and sparse ice fringe for this simulation.
        let mut geom_rng = Rng::new(
            (self.noise_seed.to_bits() as u64).wrapping_mul(0x517c_c1b7_2722_0a95)
                ^ 0xa076_1d64_78bd_642f,
        );
        let lobe_count = ((width / 48.0).round() as usize).clamp(4, 24);
        self.lobes.clear();
        self.lobes.reserve(lobe_count);
        for _ in 0..lobe_count {
            self.lobes.push(OverhangLobe {
                u: geom_rng.range(0.05, 0.95),
                width: geom_rng.range(5.0, 14.0),
                depth: geom_rng.range(1.2, 3.5),
            });
        }

        self.fringe.clear();
        let inner_span = (width - (self.radius + 6.0) * 2.0).max(0.0);
        if inner_span > 12.0 {
            let mut x = self.radius + 6.0;
            let right_limit = width - self.radius - 6.0;
            while x < right_limit {
                self.fringe.push(FringeNeedle {
                    u: x / width,
                    angle: (geom_rng.next_f32() - 0.5) * 0.5,
                    scale: geom_rng.range(0.6, 1.1),
                    side: if geom_rng.next_f32() < 0.5 { 1.0 } else { -1.0 },
                });
                x += geom_rng.range(10.0, 22.0);
            }
        }
    }

    fn ensure_width(&mut self, width: f32) {
        if width > 100.0 && (width - self.cap_width).abs() > 2.0 {
            self.rebuild_cap(width, true);
        }
    }

    fn bin_w(&self) -> f32 {
        if self.drift.len() > 1 {
            self.cap_width / (self.drift.len() - 1) as f32
        } else {
            4.0
        }
    }

    fn sample_slice(slice: &[f32], width: f32, x_rel: f32) -> f32 {
        if slice.is_empty() {
            return 0.0;
        }
        let u = (x_rel / width.max(1.0)).clamp(0.0, 1.0);
        let pos = u * (slice.len() - 1) as f32;
        let lo = pos.floor() as usize;
        let hi = (lo + 1).min(slice.len() - 1);
        lerp(slice[lo], slice[hi], pos - lo as f32)
    }

    fn drift_at(&self, x_rel: f32) -> f32 {
        Self::sample_slice(&self.drift, self.cap_width, x_rel)
    }

    fn cap_at(&self, x_rel: f32) -> f32 {
        Self::sample_slice(&self.cap, self.cap_width, x_rel)
    }

    fn lobe_depth(&self, x_rel: f32) -> f32 {
        let mut depth = 0.0f32;
        for lobe in &self.lobes {
            let center = lobe.u * self.cap_width;
            let q = (x_rel - center) / (lobe.width * 0.5);
            if q > -1.0 && q < 1.0 {
                let local_cap = self.cap_at(center);
                let deep =
                    ((self.drift_at(center) / (local_cap + 0.01) - 0.45) / 0.45).clamp(0.0, 1.0);
                if deep > 0.0 {
                    depth = depth.max(lobe.depth * (1.0 - q * q).max(0.0).sqrt() * deep);
                }
            }
        }
        depth
    }

    fn fill_ratio(&self) -> f32 {
        let sum: f32 = self.drift.iter().sum();
        let cap_sum: f32 = self.cap.iter().sum();
        if cap_sum > 0.0 {
            (sum / cap_sum).clamp(0.0, 1.0)
        } else {
            0.0
        }
    }

    fn target_frost_intensity(&self) -> f32 {
        (BASE_FROST + self.fill_ratio() * (1.0 - BASE_FROST)).clamp(BASE_FROST, 1.0)
    }

    fn spawn_flake(&mut self, layer: FlakeLayer, sky: SkyGeometry, anywhere: bool) -> Flake {
        let (r_lo, r_hi, vy_lo, vy_hi, a_lo, a_hi, amp_lo, amp_hi) = match layer {
            FlakeLayer::Far => (0.55, 0.95, 7.0, 11.0, 0.18, 0.34, 3.0, 6.0),
            FlakeLayer::Mid => (1.6, 3.0, 14.0, 22.0, 0.60, 0.95, 5.0, 11.0),
        };
        let y_rel = if anywhere {
            let max_y = if sky.full_backdrop {
                lerp(sky.sky_top_rel, sky.sky_bottom_rel, 0.78)
            } else {
                0.0
            };
            self.rng.range(sky.sky_top_rel, max_y)
        } else if sky.full_backdrop {
            sky.sky_top_rel - self.rng.range(6.0, 34.0)
        } else {
            sky.sky_top_rel + self.rng.range(0.0, 16.0)
        };
        Flake {
            layer,
            x_norm: self.rng.next_f32(),
            y_rel,
            radius: self.rng.range(r_lo, r_hi),
            vy: self.rng.range(vy_lo, vy_hi),
            alpha: self.rng.range(a_lo, a_hi),
            sway_amp: self.rng.range(amp_lo, amp_hi),
            sway_freq: self.rng.range(0.6, 1.6),
            sway_phase: self.rng.range(0.0, TAU),
            drift_vx: self.rng.range(-2.0, 2.0),
            rotation: self.rng.range(0.0, TAU),
            spin: self.rng.range(-0.7, 0.7),
            variant: self.rng.next_usize(CRYSTAL_SPECS.len()),
            tumble_freq: self.rng.range(0.8, 2.2),
        }
    }

    fn sync_flakes(&mut self, sky: SkyGeometry, anywhere: bool) {
        let want_far = ((sky.sky_width / 24.0) * SNOW_INTENSITY)
            .round()
            .clamp(8.0, 48.0) as usize;
        let want_mid = ((sky.sky_width / 50.0) * SNOW_INTENSITY)
            .round()
            .clamp(6.0, 28.0) as usize;

        for (layer, want) in [(FlakeLayer::Far, want_far), (FlakeLayer::Mid, want_mid)] {
            let have = self.flakes.iter().filter(|f| f.layer == layer).count();
            if have < want {
                for _ in have..want {
                    let flake = self.spawn_flake(layer, sky, anywhere);
                    self.flakes.push(flake);
                }
            } else if have > want {
                let mut drop = have - want;
                self.flakes.retain(|f| {
                    if f.layer == layer && drop > 0 {
                        drop -= 1;
                        false
                    } else {
                        true
                    }
                });
            }
        }
    }

    fn step(&mut self, dt: f32, sky: SkyGeometry) {
        let dt = dt.clamp(0.0, 0.05);
        if dt <= 0.0 {
            return;
        }
        self.ensure_width(sky.comp_width);
        self.elapsed += dt;
        self.sync_flakes(sky, false);

        let elapsed = self.elapsed;
        let sky_w = sky.sky_width.max(220.0);
        let mut landings: Vec<(f32, f32)> = Vec::new();
        let comp_right = sky.comp_left + sky.comp_width;

        for i in 0..self.flakes.len() {
            let layer = self.flakes[i].layer;
            let wind_k = match layer {
                FlakeLayer::Far => 0.35,
                FlakeLayer::Mid => 0.75,
            };

            let f = &mut self.flakes[i];
            f.y_rel += f.vy * dt;
            f.rotation = (f.rotation + f.spin * dt).rem_euclid(TAU);
            let vx = wind_velocity(elapsed, f.y_rel - sky.sky_top_rel) * wind_k
                + (elapsed * f.sway_freq + f.sway_phase).cos() * f.sway_amp * 0.6
                + f.drift_vx;
            f.x_norm += (vx * dt) / sky_w;
            if f.x_norm < -0.02 {
                f.x_norm += 1.04;
            } else if f.x_norm > 1.02 {
                f.x_norm -= 1.04;
            }
            // Pull flakes into range if we just switched from full backdrop to strip mode.
            if f.y_rel < sky.sky_top_rel - 42.0 {
                f.y_rel = sky.sky_top_rel;
            }

            let x_sky = f.x_norm * sky_w;
            let y_rel = f.y_rel;
            let radius = f.radius;
            let over_composer = x_sky >= sky.comp_left && x_sky <= comp_right;
            let x_rel = x_sky - sky.comp_left;

            if layer == FlakeLayer::Mid && over_composer {
                let surface_y =
                    corner_base_y(x_rel, self.cap_width, self.radius) - self.drift_at(x_rel);
                if y_rel >= surface_y {
                    landings.push((x_rel, radius * 0.30));
                    self.flakes[i] = self.spawn_flake(FlakeLayer::Mid, sky, false);
                    continue;
                }
            }

            let limit = if layer == FlakeLayer::Far && over_composer {
                6.0
            } else if sky.full_backdrop {
                sky.sky_bottom_rel + 10.0
            } else {
                4.0
            };
            if y_rel > limit {
                self.flakes[i] = self.spawn_flake(layer, sky, false);
            }
        }

        for (x_rel, mass) in landings {
            self.deposit(x_rel, mass);
        }
        self.relax_drift();

        // Gravity-driven falling chunks knocked off on Send.
        let chunk_limit = sky.comp_height + CHUNK_FALL_SLACK + 8.0;
        for chunk in &mut self.chunks {
            chunk.vy += 520.0 * dt;
            chunk.vx *= 0.99;
            chunk.x += chunk.vx * dt;
            chunk.y += chunk.vy * dt;
        }
        self.chunks.retain(|c| c.y < chunk_limit);

        // Occasional crystalline ridge glints.
        if self.drift.len() > 4 && self.rng.next_f32() < dt * 0.9 {
            for _ in 0..8 {
                let bin = 2 + self.rng.next_usize(self.drift.len() - 4);
                if self.drift[bin] > 3.5 {
                    self.sparkles.push(Sparkle {
                        bin,
                        y_offset: self.rng.range(0.8, 3.0),
                        age: 0.0,
                        life: self.rng.range(0.7, 1.4),
                        size: self.rng.range(1.8, 3.2),
                    });
                    break;
                }
            }
        }
        for s in &mut self.sparkles {
            s.age += dt;
        }
        self.sparkles.retain(|s| s.age < s.life);

        // Smoothly track snowcap fullness into corner frost strength.
        let target = self.target_frost_intensity();
        self.frost_intensity += (target - self.frost_intensity) * (dt * 0.8).min(1.0);
    }

    fn deposit(&mut self, x_rel: f32, mass: f32) {
        let n = self.drift.len();
        if n < 2 {
            return;
        }
        let bin_w = self.bin_w();
        let center = x_rel / bin_w;
        let center_i = center.round() as isize;
        let sigma = 2.6f32;
        let denom = 2.0 * sigma * sigma;
        for k in -8..=8 {
            let idx = center_i + k;
            if idx >= 0 && (idx as usize) < n {
                let i = idx as usize;
                let dist = i as f32 - center;
                let w = (-(dist * dist) / denom).exp();
                self.drift[i] = (self.drift[i] + mass * w).min(self.cap[i]);
            }
        }
    }

    fn relax_drift(&mut self) {
        let n = self.drift.len();
        if n < 2 {
            return;
        }
        let max_slope = self.bin_w() * 0.6;
        for _ in 0..2 {
            for i in 0..(n - 1) {
                let diff = self.drift[i] - self.drift[i + 1];
                if diff.abs() > max_slope {
                    let transfer = (diff.abs() - max_slope) * 0.4 * diff.signum();
                    self.drift[i] = (self.drift[i] - transfer).clamp(0.0, self.cap[i]);
                    self.drift[i + 1] = (self.drift[i + 1] + transfer).clamp(0.0, self.cap[i + 1]);
                }
            }
        }
    }

    /// Knocks roughly 70% of the accumulated snowcap off the lip as tumbling chunks.
    fn shake(&mut self, spawn_chunks: bool) {
        let n = self.drift.len();
        if n < 2 {
            return;
        }
        let bin_w = self.bin_w();
        for i in 0..n {
            let removed = self.drift[i] * 0.70;
            self.drift[i] -= removed;
            if !spawn_chunks || removed < 0.2 {
                continue;
            }
            let count = (removed / 2.6).ceil() as usize;
            for _ in 0..count {
                if self.chunks.len() >= MAX_CHUNKS || self.rng.next_f32() > 0.6 {
                    continue;
                }
                let x = (i as f32 * bin_w + (self.rng.next_f32() - 0.5) * bin_w)
                    .clamp(0.0, self.cap_width);
                let y =
                    corner_base_y(x, self.cap_width, self.radius) - self.rng.next_f32() * removed;
                self.chunks.push(Chunk {
                    x,
                    y,
                    vx: (self.rng.next_f32() - 0.5) * 34.0,
                    vy: -self.rng.next_f32() * 46.0 - 8.0,
                    radius: self.rng.range(0.8, 2.3),
                });
            }
        }
        self.sparkles.clear();
    }
}

/// Shared state driven at 30fps by whichever winter layer renders first on a
/// pulse tick, keeping the backdrop snowfall, snowcap, and inner frost in lockstep.
struct SnowEngine {
    animate: bool,
    sim: SnowSimulation,
    settled: SnowSimulation,
    started: Instant,
    stepped: Option<u64>,
    has_backdrop: bool,
    scattered_backdrop: bool,
    composer_bounds: Option<Bounds<Pixels>>,
    backdrop_bounds: Option<Bounds<Pixels>>,
    rime_cache: RimeCache,
}

impl SnowEngine {
    fn new(seed: u64) -> Self {
        Self {
            animate: true,
            sim: SnowSimulation::new(seed, COMPOSER_RADIUS),
            settled: SnowSimulation::settled(seed ^ 0x517c_c1b7_2722_0a95, COMPOSER_RADIUS),
            started: Instant::now(),
            stepped: None,
            has_backdrop: false,
            scattered_backdrop: false,
            composer_bounds: None,
            backdrop_bounds: None,
            rime_cache: RimeCache::default(),
        }
    }

    fn current_sky(&self) -> SkyGeometry {
        if self.has_backdrop
            && let (Some(backdrop), Some(composer)) = (self.backdrop_bounds, self.composer_bounds)
            && backdrop.size.width.as_f32() > 100.0
            && composer.size.width.as_f32() > 100.0
        {
            return SkyGeometry::backdrop(backdrop, composer);
        }
        let (w, h) = self
            .composer_bounds
            .map(|b| (b.size.width.as_f32(), b.size.height.as_f32()))
            .unwrap_or((680.0, 84.0));
        SkyGeometry::strip(w, h)
    }

    fn advance(&mut self, reduced: bool, visible: bool) {
        let sky = self.current_sky();
        if reduced {
            self.settled.ensure_width(sky.comp_width);
            return;
        }
        let tick = (self.started.elapsed().as_secs_f64() * 1000. / TICK_MS) as u64;
        if sky.full_backdrop && !self.scattered_backdrop {
            self.sim.ensure_width(sky.comp_width);
            self.sim.scatter_flakes(sky);
            self.scattered_backdrop = true;
        }
        if !visible {
            self.stepped = Some(tick);
            return;
        }
        if let Some(prev) = self.stepped {
            if tick > prev {
                // Cap catch-up steps so waking from sleep or switching tabs
                // never dumps a sudden wall of snow in one frame.
                let steps = (tick - prev).min(3);
                for _ in 0..steps {
                    let dt = (TICK_MS / 1000.) as f32;
                    self.sim.step(dt, sky);
                }
                self.stepped = Some(tick);
            }
        } else {
            self.sim.ensure_width(sky.comp_width);
            self.stepped = Some(tick);
        }
    }
}

/// Live snowfall, snowcap, and shake chunks mounted directly on `#composer-box`.
pub(crate) struct ComposerSnow {
    engine: Arc<Mutex<SnowEngine>>,
    anchor: AnchorSlot,
    frost: Entity<ComposerFrost>,
    backdrop: Entity<SnowBackdrop>,
    visibility: Option<gpui::Subscription>,
}

impl ComposerSnow {
    pub(crate) fn new(seed: u64, cx: &mut Context<Self>) -> Self {
        let engine = Arc::new(Mutex::new(SnowEngine::new(seed)));
        let frost_engine = engine.clone();
        let frost = cx.new(|_| ComposerFrost {
            engine: frost_engine,
            radius: COMPOSER_RADIUS,
        });
        let backdrop_engine = engine.clone();
        let backdrop = cx.new(|_| SnowBackdrop {
            engine: backdrop_engine,
            anchor: AnchorSlot::default(),
        });
        Self {
            engine,
            anchor: AnchorSlot::default(),
            frost,
            backdrop,
            visibility: None,
        }
    }

    pub(crate) fn frost_view(&self) -> Entity<ComposerFrost> {
        self.frost.clone()
    }

    pub(crate) fn backdrop_view(&self) -> Entity<SnowBackdrop> {
        self.backdrop.clone()
    }

    pub(crate) fn configure(&mut self, has_backdrop: bool, animate: bool, cx: &mut Context<Self>) {
        let Ok(mut engine) = self.engine.lock() else {
            return;
        };
        if (engine.has_backdrop, engine.animate) == (has_backdrop, animate) {
            return;
        }
        engine.animate = animate;
        engine.has_backdrop = has_backdrop;
        if !has_backdrop {
            engine.backdrop_bounds = None;
        }
        drop(engine);
        self.notify_layers(cx);
    }

    fn notify_layers(&self, cx: &mut Context<Self>) {
        cx.notify();
        self.frost.update(cx, |_, cx| cx.notify());
        self.backdrop.update(cx, |_, cx| cx.notify());
    }

    /// Knocks snow off the composer's top edge when the user sends a message.
    pub(crate) fn shake(&mut self, cx: &mut Context<Self>) {
        if let Ok(mut engine) = self.engine.lock() {
            let animate = !cx.reduce_motion() && engine.animate;
            engine.sim.shake(animate);
        }
        cx.notify_paint();
        self.frost.update(cx, |_, cx| cx.notify_paint());
    }

    /// Overlay anchored to `#composer-box`, extending `SKY_HEIGHT` above its top
    /// border and `CHUNK_FALL_SLACK` below its bottom border so wrapped corners,
    /// overhang lobes, active-chat snowfall, and shake chunks stay unclipped.
    pub(crate) fn placement() -> gpui::StyleRefinement {
        gpui::StyleRefinement::default()
            .absolute()
            .left(px(-SIDE_SLACK))
            .right(px(-SIDE_SLACK))
            .top(px(-SKY_HEIGHT))
            .bottom(px(-CHUNK_FALL_SLACK))
    }

    fn composer_bounds(overlay: Bounds<Pixels>) -> Bounds<Pixels> {
        Bounds::new(
            overlay.origin + point(px(SIDE_SLACK), px(SKY_HEIGHT)),
            size(
                (overlay.size.width - px(2. * SIDE_SLACK)).max(px(0.)),
                (overlay.size.height - px(SKY_HEIGHT + CHUNK_FALL_SLACK)).max(px(44.)),
            ),
        )
    }

    pub(crate) fn frost_placement(radius: f32) -> gpui::StyleRefinement {
        gpui::StyleRefinement::default()
            .absolute()
            .inset(px(1.))
            .rounded(px((radius - 1.).max(0.)))
            .overflow_hidden()
    }

    pub(crate) fn backdrop_placement() -> gpui::StyleRefinement {
        gpui::StyleRefinement::default().absolute().inset_0()
    }
}

impl Render for ComposerSnow {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.visibility.get_or_insert_with(|| {
            cx.observe_window_visibility(window, |this, _, _, cx| this.notify_layers(cx))
        });
        let reduced = cx.reduce_motion() || !self.engine.lock().is_ok_and(|e| e.animate);
        let visible = window.is_visible();
        if let Some(overlay_bounds) = self.anchor.get()
            && overlay_bounds.size.width.as_f32() > 40. + 2. * SIDE_SLACK
            && let Ok(mut engine) = self.engine.lock()
        {
            engine.composer_bounds = Some(Self::composer_bounds(overlay_bounds));
        }

        if !reduced && visible {
            crate::pulse::request(crate::pulse::Rate::Smooth, window, cx);
        }
        if let Ok(mut engine) = self.engine.lock() {
            engine.advance(reduced, visible);
        }

        let engine = self.engine.clone();
        let light = theme::is_light();
        div().size_full().child(self.anchor.probe()).child(
            canvas(
                |_, _, _| {},
                move |bounds, _, window, _| {
                    if !window.is_visible() {
                        return;
                    }
                    let Ok(mut engine) = engine.lock() else {
                        return;
                    };
                    let comp_bounds = Self::composer_bounds(bounds);
                    engine.composer_bounds = Some(comp_bounds);
                    let draw_strip_flakes = !engine.has_backdrop && !reduced;
                    let sim = if reduced {
                        &engine.settled
                    } else {
                        &engine.sim
                    };
                    if draw_strip_flakes {
                        let strip_sky = SkyGeometry::strip(
                            comp_bounds.size.width.as_f32(),
                            comp_bounds.size.height.as_f32(),
                        );
                        paint_flakes(comp_bounds.origin, sim, strip_sky, light, window);
                    }
                    if !reduced {
                        winter::paint::paint_landscape(comp_bounds, sim, light, window);
                    }
                    paint_snowcap(comp_bounds, sim, !reduced, light, window);
                    if !reduced {
                        paint_chunks(comp_bounds, sim, light, window);
                    }
                },
            )
            .size_full(),
        )
    }
}

/// Full-pane empty-session snowfall backdrop rendered behind the hero headline
/// so falling snowflakes drift across the sky without colliding with the title.
pub(crate) struct SnowBackdrop {
    engine: Arc<Mutex<SnowEngine>>,
    anchor: AnchorSlot,
}

impl Render for SnowBackdrop {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let reduced = cx.reduce_motion() || !self.engine.lock().is_ok_and(|e| e.animate);
        let visible = window.is_visible();
        if let Some(bounds) = self.anchor.get()
            && bounds.size.width.as_f32() > 40.0
            && let Ok(mut engine) = self.engine.lock()
        {
            engine.backdrop_bounds = Some(bounds);
        }

        if !reduced && visible {
            crate::pulse::request(crate::pulse::Rate::Smooth, window, cx);
        }
        if let Ok(mut engine) = self.engine.lock() {
            engine.advance(reduced, visible);
        }

        let engine = self.engine.clone();
        let light = theme::is_light();
        div().size_full().child(self.anchor.probe()).child(
            canvas(
                |_, _, _| {},
                move |bounds, _, window, _| {
                    if reduced || !window.is_visible() {
                        return;
                    }
                    let Ok(mut engine) = engine.lock() else {
                        return;
                    };
                    engine.backdrop_bounds = Some(bounds);
                    let Some(comp_bounds) = engine.composer_bounds else {
                        return;
                    };
                    if comp_bounds.size.width.as_f32() < 80.0 {
                        return;
                    }
                    let sky = SkyGeometry::backdrop(bounds, comp_bounds);
                    let sky_origin = point(bounds.origin.x, comp_bounds.origin.y);
                    paint_flakes(sky_origin, &engine.sim, sky, light, window);
                },
            )
            .size_full(),
        )
    }
}

/// Contact shadow, radial corner glow, branching corner rime, and sparse top
/// ice fringe painted inside `#composer-box` behind the input and controls.
pub(crate) struct ComposerFrost {
    engine: Arc<Mutex<SnowEngine>>,
    radius: f32,
}

impl Render for ComposerFrost {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let reduced = cx.reduce_motion() || !self.engine.lock().is_ok_and(|e| e.animate);
        let visible = window.is_visible();
        if !reduced && visible {
            crate::pulse::request(crate::pulse::Rate::Smooth, window, cx);
        }
        if let Ok(mut engine) = self.engine.lock() {
            engine.advance(reduced, visible);
        }

        let engine = self.engine.clone();
        let inner_radius = (self.radius - 1.0).max(0.0);
        let light = theme::is_light();
        div().size_full().child(
            canvas(
                |_, _, _| {},
                move |bounds, _, window, _| {
                    if !window.is_visible() {
                        return;
                    }
                    let Ok(mut engine) = engine.lock() else {
                        return;
                    };
                    let w = bounds.size.width.as_f32();
                    let h = bounds.size.height.as_f32();
                    if w < 80.0 || h < 44.0 {
                        return;
                    }
                    engine.rime_cache.ensure(w, h, inner_radius);
                    let sim = if reduced {
                        &engine.settled
                    } else {
                        &engine.sim
                    };
                    paint_frost_interior(
                        bounds,
                        inner_radius,
                        sim,
                        &engine.rime_cache,
                        light,
                        window,
                    );
                },
            )
            .size_full(),
        )
    }
}

// ============================================================================
// Pre-tessellated six-armed snowflake crystal meshes
// ============================================================================

struct CrystalSpec {
    stroke_w: f32,
    short: f32,
    core: f32,
    tip: f32,
    branches: &'static [(f32, f32)],
}

const CRYSTAL_SPECS: [CrystalSpec; 6] = [
    // Classic stellar dendrite
    CrystalSpec {
        stroke_w: 0.145,
        short: 1.0,
        core: 0.0,
        tip: 0.0,
        branches: &[(0.42, 0.34), (0.68, 0.24)],
    },
    // Fern-like dendrite
    CrystalSpec {
        stroke_w: 0.125,
        short: 1.0,
        core: 0.0,
        tip: 0.0,
        branches: &[(0.22, 0.18), (0.40, 0.26), (0.58, 0.22), (0.76, 0.14)],
    },
    // Broad hexagonal plate with outer tips
    CrystalSpec {
        stroke_w: 0.145,
        short: 1.0,
        core: 0.30,
        tip: 0.0,
        branches: &[(0.62, 0.22)],
    },
    // Sectored tip star (hex tips on each arm)
    CrystalSpec {
        stroke_w: 0.145,
        short: 1.0,
        core: 0.18,
        tip: 0.17,
        branches: &[],
    },
    // Triple-branched royal crystal
    CrystalSpec {
        stroke_w: 0.135,
        short: 1.0,
        core: 0.12,
        tip: 0.0,
        branches: &[(0.34, 0.30), (0.60, 0.30), (0.84, 0.13)],
    },
    // Compact star
    CrystalSpec {
        stroke_w: 0.165,
        short: 0.78,
        core: 0.0,
        tip: 0.0,
        branches: &[(0.50, 0.40)],
    },
];

struct CrystalMesh {
    tris: Vec<[(f32, f32); 3]>,
}

fn crystal_meshes() -> &'static [CrystalMesh; 6] {
    static MESHES: OnceLock<[CrystalMesh; 6]> = OnceLock::new();
    MESHES.get_or_init(|| std::array::from_fn(|idx| build_crystal_mesh(&CRYSTAL_SPECS[idx])))
}

fn build_crystal_mesh(spec: &CrystalSpec) -> CrystalMesh {
    let mut tris = Vec::with_capacity(180);
    let len = spec.short;
    let half_w = spec.stroke_w * 0.5;
    let s60 = (PI / 3.0).sin();
    let c60 = (PI / 3.0).cos();

    for k in 0..6 {
        let angle = k as f32 * TAU / 6.0;
        let (sin_a, cos_a) = angle.sin_cos();
        let rot = |x: f32, y: f32| (x * cos_a - y * sin_a, x * sin_a + y * cos_a);

        let (x0, y0) = rot(0.0, 0.0);
        let (x1, y1) = rot(0.0, -len);
        push_capsule(&mut tris, x0, y0, x1, y1, half_w);

        for &(t, bl_ratio) in spec.branches {
            let y = -len * t;
            let bl = len * bl_ratio;
            let (bx0, by0) = rot(0.0, y);
            let (blx, bly) = rot(-bl * s60, y - bl * c60);
            let (brx, bry) = rot(bl * s60, y - bl * c60);
            push_capsule(&mut tris, bx0, by0, blx, bly, half_w * 0.88);
            push_capsule(&mut tris, bx0, by0, brx, bry, half_w * 0.88);
        }

        if spec.tip > 0.0 {
            let (tx, ty) = rot(0.0, -len);
            push_regular_hex(&mut tris, tx, ty, len * spec.tip, angle);
        }
    }

    if spec.core > 0.0 {
        push_regular_hex(&mut tris, 0.0, 0.0, spec.core, 0.0);
    }
    push_regular_hex(&mut tris, 0.0, 0.0, spec.stroke_w * 0.85, 0.0);

    CrystalMesh { tris }
}

/// Appends a line segment with beveled round caps as clean triangles.
fn push_capsule(tris: &mut Vec<[(f32, f32); 3]>, x0: f32, y0: f32, x1: f32, y1: f32, half_w: f32) {
    let dx = x1 - x0;
    let dy = y1 - y0;
    let len = (dx * dx + dy * dy).sqrt();
    if len < 1e-4 {
        return;
    }
    let ux = dx / len;
    let uy = dy / len;
    let nx = -uy * half_w;
    let ny = ux * half_w;
    let p0l = (x0 + nx, y0 + ny);
    let p0r = (x0 - nx, y0 - ny);
    let p1l = (x1 + nx, y1 + ny);
    let p1r = (x1 - nx, y1 - ny);

    tris.push([p0l, p1l, p1r]);
    tris.push([p0l, p1r, p0r]);

    // Tapered end cap on the outer tip (`x1, y1`) so arms look softly rounded.
    let tip = (x1 + ux * half_w * 0.85, y1 + uy * half_w * 0.85);
    tris.push([p1l, tip, p1r]);
}

fn push_regular_hex(tris: &mut Vec<[(f32, f32); 3]>, cx: f32, cy: f32, radius: f32, rotation: f32) {
    let mut pts = [(0.0f32, 0.0f32); 6];
    for (k, pt) in pts.iter_mut().enumerate() {
        let a = rotation + k as f32 * TAU / 6.0 - PI * 0.5;
        *pt = (cx + a.cos() * radius, cy + a.sin() * radius);
    }
    for k in 0..6 {
        tris.push([(cx, cy), pts[k], pts[(k + 1) % 6]]);
    }
}

fn paint_crystal_flake(
    center: Point<Pixels>,
    radius: f32,
    rotation: f32,
    tumble_y: f32,
    variant: usize,
    color: Hsla,
    window: &mut Window,
) {
    let mesh = &crystal_meshes()[variant % CRYSTAL_SPECS.len()];
    if mesh.tris.is_empty() {
        return;
    }
    let (sin_r, cos_r) = rotation.sin_cos();
    let xform = |(ux, uy): (f32, f32)| -> Point<Pixels> {
        let sx = ux * radius;
        let sy = uy * radius * tumble_y;
        center + point(px(sx * cos_r - sy * sin_r), px(sx * sin_r + sy * cos_r))
    };
    let st = (point(0., 1.), point(0., 1.), point(0., 1.));
    let mut path = Path::new(xform(mesh.tris[0][0]));
    for &[a, b, c] in &mesh.tris {
        path.push_triangle((xform(a), xform(b), xform(c)), st);
    }
    window.paint_path(path, color);
}

// ============================================================================
// Cached branching corner rime geometry
// ============================================================================

#[derive(Clone, Copy, Debug)]
struct RimeSegment {
    x0: f32,
    y0: f32,
    x1: f32,
    y1: f32,
    depth: usize,
}

#[derive(Default)]
struct RimeCache {
    width: u32,
    height: u32,
    radius: u32,
    /// Pre-tessellated triangles grouped by recursion depth `0..=RIME_MAX_DEPTH`.
    depth_tris: [Vec<[(f32, f32); 3]>; RIME_MAX_DEPTH + 1],
    segments: Vec<RimeSegment>,
}

impl RimeCache {
    fn ensure(&mut self, w: f32, h: f32, inner_radius: f32) {
        let q_w = w.round().max(1.0) as u32;
        let q_h = h.round().max(1.0) as u32;
        let q_r = inner_radius.round().max(0.0) as u32;
        if self.width == q_w && self.height == q_h && self.radius == q_r {
            return;
        }
        self.width = q_w;
        self.height = q_h;
        self.radius = q_r;
        self.segments = build_rime_segments(w, h, inner_radius);
        for bucket in &mut self.depth_tris {
            bucket.clear();
        }
        for seg in &self.segments {
            let d = seg.depth.min(RIME_MAX_DEPTH);
            let width = (0.85 - d as f32 * 0.15).max(0.45);
            push_capsule(
                &mut self.depth_tris[d],
                seg.x0,
                seg.y0,
                seg.x1,
                seg.y1,
                width * 0.5,
            );
        }
    }
}

/// Returns true iff `(x, y)` lies strictly within the rounded inner rectangle
/// `[0, w] × [0, h]` with corner radius `r`, keeping all frost strokes clipped
/// cleanly inside `#composer-box`'s rounded corners.
fn inside_rounded_rect(x: f32, y: f32, w: f32, h: f32, r: f32) -> bool {
    if x < 0.0 || x > w || y < 0.0 || y > h {
        return false;
    }
    let r = r.min(w * 0.5).min(h * 0.5).max(0.0);
    if r <= 0.0 {
        return true;
    }
    let (cx, cy) = if x < r && y < r {
        (r, r)
    } else if x > w - r && y < r {
        (w - r, r)
    } else if x < r && y > h - r {
        (r, h - r)
    } else if x > w - r && y > h - r {
        (w - r, h - r)
    } else {
        return true;
    };
    let dx = x - cx;
    let dy = y - cy;
    dx * dx + dy * dy <= r * r + 0.25
}

fn build_rime_segments(w: f32, h: f32, inner_radius: f32) -> Vec<RimeSegment> {
    let mut out = Vec::with_capacity(220);
    let mut rng = Rng::new(99);
    let r = inner_radius.min(w * 0.5).min(h * 0.5).max(0.0);

    #[allow(clippy::too_many_arguments)]
    fn grow(
        out: &mut Vec<RimeSegment>,
        rng: &mut Rng,
        x: f32,
        y: f32,
        angle: f32,
        length: f32,
        depth: usize,
        w: f32,
        h: f32,
        r: f32,
    ) {
        let x1 = x + angle.cos() * length;
        let y1 = y + angle.sin() * length;
        if !inside_rounded_rect(x, y, w, h, r) || !inside_rounded_rect(x1, y1, w, h, r) {
            return;
        }
        out.push(RimeSegment {
            x0: x,
            y0: y,
            x1,
            y1,
            depth,
        });
        if depth >= RIME_MAX_DEPTH || length < 2.2 {
            return;
        }
        for tt in [0.30, 0.55, 0.80] {
            let px = x + (x1 - x) * tt;
            let py = y + (y1 - y) * tt;
            let l2 = length * (0.50 - 0.25 * tt) * rng.range(0.7, 1.2);
            if rng.next_f32() < 0.75 {
                grow(out, rng, px, py, angle + PI / 3.0, l2, depth + 1, w, h, r);
            }
            if rng.next_f32() < 0.75 {
                grow(out, rng, px, py, angle - PI / 3.0, l2, depth + 1, w, h, r);
            }
        }
    }

    // Bottom-left (54px reach) and bottom-right (44px reach) keep the central
    // input area and send button crisp and unobstructed.
    let corners = [
        (
            0.0f32,
            h,
            1.0f32,
            -1.0f32,
            16usize,
            RIME_BL_REACH.min(w * 0.22),
        ),
        (w, h, -1.0f32, -1.0f32, 12usize, RIME_BR_REACH.min(w * 0.18)),
    ];
    for (cx, cy, sx, sy, seeds, reach) in corners {
        let arc_cx = cx + sx * r;
        let arc_cy = cy + sy * r;
        for _ in 0..seeds {
            let along = rng.next_f32().powf(1.2) * reach;
            let (x, y, nx, ny) = if along < r {
                // Anchor directly on the quarter-circle corner arc so crystals
                // grow radially inward from the rounded glass edge.
                let frac = along / r.max(1.0);
                let theta = frac * (PI * 0.5);
                let ax = arc_cx - sx * r * theta.cos();
                let ay = arc_cy - sy * r * theta.sin();
                (ax, ay, sx * theta.cos(), sy * theta.sin())
            } else if rng.next_f32() < 0.55 {
                (cx + sx * along, cy - 0.5, 0.0, sy)
            } else {
                (cx + sx * 0.5, cy + sy * along.min(h * 0.55), sx, 0.0)
            };
            let diag = sy.atan2(sx);
            let norm = ny.atan2(nx);
            let mut delta = diag - norm;
            while delta > PI {
                delta -= TAU;
            }
            while delta < -PI {
                delta += TAU;
            }
            let ang = norm + delta * 0.35 + (rng.next_f32() - 0.5) * 0.8;
            let fall = (1.0 - along / reach.max(1.0)).max(0.0).powf(1.4);
            let len = 3.0 + 16.0 * fall * rng.range(0.6, 1.0);
            grow(&mut out, &mut rng, x, y, ang, len, 0, w, h, r);
        }
    }

    out
}

// ============================================================================
// Painting: snowfall, snowcap, glints, chunks, and frosted interior
// ============================================================================

fn paint_flakes(
    sky_origin: Point<Pixels>,
    sim: &SnowSimulation,
    sky: SkyGeometry,
    light: bool,
    window: &mut Window,
) {
    let flake_color: Hsla = if light {
        rgb(0x6f94be).into()
    } else {
        rgb(0xf4f7fb).into()
    };
    let sky_w = sky.sky_width.max(1.0);
    let comp_right = sky.comp_left + sky.comp_width;
    // Keep the full simulation height and landing rate, but fade in below
    // transcript controls. Empty-session snow already paints behind content.
    let (fade_start, fade_end) = if sky.full_backdrop {
        (sky.sky_top_rel, sky.sky_top_rel + 46.)
    } else {
        (-SCENE_HEIGHT + 4., -SCENE_HEIGHT + 20.)
    };

    for f in &sim.flakes {
        let x = f.x_norm * sky_w;
        if x < -6.0 || x > sky_w + 6.0 {
            continue;
        }
        let top_fade = smoothstep(fade_start, fade_end, f.y_rel);
        let side_fade = if sky.full_backdrop {
            1.0
        } else {
            smoothstep(0.0, 18.0, x) * smoothstep(0.0, 18.0, sky_w - x)
        };
        let over_composer = x >= sky.comp_left && x <= comp_right;
        let mut alpha = f.alpha * top_fade * side_fade * if light { 0.82 } else { 1.0 };
        if f.layer == FlakeLayer::Far && over_composer {
            alpha *= 1.0 - smoothstep(-40.0, 4.0, f.y_rel);
        }
        if sky.full_backdrop && !over_composer && f.y_rel > 0.0 {
            alpha *= 1.0 - smoothstep(0.0, (sky.sky_bottom_rel - 10.0).max(20.0), f.y_rel);
        }
        if alpha < 0.015 {
            continue;
        }

        let center = sky_origin + point(px(x), px(f.y_rel));
        match f.layer {
            FlakeLayer::Far => {
                // Soft distant speck: small Gaussian glow + gentle core dot, no hard ring.
                let core_d = f.radius * 2.0;
                window.paint_drop_shadows(
                    Bounds::new(
                        center - point(px(f.radius * 0.6), px(f.radius * 0.6)),
                        size(px(f.radius * 1.2), px(f.radius * 1.2)),
                    ),
                    Corners::all(px(f.radius * 0.6)),
                    &[BoxShadow {
                        color: flake_color.opacity(alpha * 0.42),
                        offset: point(px(0.), px(0.)),
                        blur_radius: px(f.radius * 2.2),
                        spread_radius: px(0.),
                        inset: false,
                    }],
                );
                window.paint_quad(
                    fill(
                        Bounds::new(
                            center - point(px(f.radius), px(f.radius)),
                            size(px(core_d), px(core_d)),
                        ),
                        flake_color.opacity(alpha * 0.85),
                    )
                    .corner_radii(px(f.radius)),
                );
            }
            FlakeLayer::Mid => {
                // Six-armed spinning, tumbling crystal flake.
                let tumble_y = 0.70 + 0.30 * (sim.elapsed * f.tumble_freq + f.sway_phase).cos();
                let visual_r = f.radius * 2.05;
                paint_crystal_flake(
                    center,
                    visual_r,
                    f.rotation,
                    tumble_y,
                    f.variant,
                    flake_color.opacity(alpha),
                    window,
                );
            }
        }
    }
}

fn paint_snowcap(
    comp_bounds: Bounds<Pixels>,
    sim: &SnowSimulation,
    draw_sparkles: bool,
    light: bool,
    window: &mut Window,
) {
    let n = sim.drift.len();
    let w = comp_bounds.size.width.as_f32();
    if n < 4 || w < 80.0 {
        return;
    }
    let origin = comp_bounds.origin;
    let bin_w = w / (n - 1) as f32;

    // Crest points along the top of the snowdrift with fine organic lumpiness.
    let mut crest: Vec<(f32, f32)> = Vec::with_capacity(n);
    let mut bottom: Vec<(f32, f32)> = Vec::with_capacity(n);
    for i in 0..n {
        let x = i as f32 * bin_w;
        let dx = x.min(w - x);
        let lip = 1.2 * smoothstep(0.0, 6.0, dx);
        let h = sim.drift[i];
        let by = corner_base_y(x, w, sim.radius);
        let lump = sim.micro[i] * (h / 6.0).min(1.0) * 0.6;
        let cy = by + 0.4 * smoothstep(0.0, 6.0, dx) - (h + lump).max(0.0);
        let bot_y = by + lip + sim.lobe_depth(x);
        crest.push((x, cy));
        bottom.push((x, bot_y));
    }

    let build_cap_path = |y_shift: f32, bottom_expand: f32| -> Option<Path<Pixels>> {
        let mut pb = PathBuilder::fill();
        trace_quadratic_crest(&mut pb, origin, &crest, y_shift);
        // Trace the bottom lip + overhang lobes right-to-left cleanly.
        let sample_step = 2.0f32;
        let mut x = w;
        loop {
            let dx = x.min(w - x);
            let lip = 1.2 * smoothstep(0.0, 6.0, dx);
            let by = corner_base_y(x, w, sim.radius)
                + lip
                + sim.lobe_depth(x)
                + y_shift
                + bottom_expand * smoothstep(0.0, 6.0, dx);
            pb.line_to(origin + point(px(x), px(by)));
            if x <= 0.0 {
                break;
            }
            x = (x - sample_step).max(0.0);
        }
        pb.close();
        pb.build().ok()
    };

    // 1. Soft grounding drop shadow directly underneath the snowcap & lobes.
    let shadow_base: Hsla = if light {
        rgb(0x284064).into()
    } else {
        rgb(0x000000).into()
    };
    let shadow_layers = if light {
        [(1.0, 0.5, 0.12), (2.2, 1.3, 0.06)]
    } else {
        [(1.0, 0.4, 0.22), (2.2, 1.2, 0.10)]
    };
    for (dy, expand, a) in shadow_layers {
        if let Some(path) = build_cap_path(dy, expand) {
            window.paint_path(path, shadow_base.opacity(a));
        }
    }

    // 2. Main top-lit snowcap body.
    if let Some(body) = build_cap_path(0.0, 0.0) {
        let (top_col, mid_col): (Hsla, Hsla) = if light {
            (rgb(0xffffff).into(), rgb(0xe4ecf5).into())
        } else {
            (rgb(0xeef2f6).into(), rgb(0xcfd8e3).into())
        };
        window.paint_path(
            body,
            linear_gradient(
                180.,
                linear_color_stop(top_col, 0.0),
                linear_color_stop(mid_col, 0.85),
            ),
        );
    }

    // 3. Lower glacier shadow & ambient occlusion band sculpted strictly inside
    // the snowcap silhouette (wrapping around both corners and overhang lobes).
    {
        let mut ao = PathBuilder::fill();
        let mut started = false;
        for i in 0..n {
            let (x, cy) = crest[i];
            let (_, bot_y) = bottom[i];
            let mid_y = lerp(cy, bot_y, 0.44);
            let pt = origin + point(px(x), px(mid_y));
            if !started {
                ao.move_to(pt);
                started = true;
            } else {
                ao.line_to(pt);
            }
        }
        let mut x = w;
        loop {
            let dx = x.min(w - x);
            let lip = 1.2 * smoothstep(0.0, 6.0, dx);
            let by = corner_base_y(x, w, sim.radius) + lip + sim.lobe_depth(x);
            ao.line_to(origin + point(px(x), px(by)));
            if x <= 0.0 {
                break;
            }
            x = (x - 2.0).max(0.0);
        }
        ao.close();
        if let Ok(path) = ao.build() {
            let ao_col: Hsla = if light {
                rgb(0x88a2c4).into()
            } else {
                rgb(0x52647e).into()
            };
            let ao_alpha = if light { 0.34 } else { 0.50 };
            window.paint_path(
                path,
                linear_gradient(
                    180.,
                    linear_color_stop(ao_col.opacity(0.0), 0.0),
                    linear_color_stop(ao_col.opacity(ao_alpha), 1.0),
                ),
            );
        }
    }

    // 4. Directional slope shading (upper-left light: lit slopes brighten, lee
    // slopes cool). Smooth the slope signal across neighbors so slices blend
    // organically without vertical seams, and bound each slice strictly inside
    // `[crest_y, bottom_y]`.
    let mut slopes = vec![0.0f32; n];
    for (i, slot) in slopes.iter_mut().enumerate().take(n - 1).skip(1) {
        *slot = ((sim.drift[i + 1] - sim.drift[i - 1]) / (2.0 * bin_w) * 1.8).clamp(-1.0, 1.0);
    }
    let mut smooth_slopes = slopes.clone();
    for _ in 0..2 {
        for (i, slot) in smooth_slopes.iter_mut().enumerate().take(n - 1).skip(1) {
            *slot = 0.25 * slopes[i - 1] + 0.50 * slopes[i] + 0.25 * slopes[i + 1];
        }
        slopes.copy_from_slice(&smooth_slopes);
    }

    let lit_col: Hsla = rgb(0xffffff).into();
    let shade_col: Hsla = if light {
        rgb(0x607ca0).into()
    } else {
        rgb(0x3a4c68).into()
    };
    let st = (point(0., 1.), point(0., 1.), point(0., 1.));
    for i in 0..(n - 1) {
        let s = (smooth_slopes[i] + smooth_slopes[i + 1]) * 0.5;
        if s.abs() < 0.04 {
            continue;
        }
        let (x0, cy0) = crest[i];
        let (x1, cy1) = crest[i + 1];
        let (_, by0) = bottom[i];
        let (_, by1) = bottom[i + 1];
        if (by0 - cy0) < 1.8 && (by1 - cy1) < 1.8 {
            continue;
        }
        let top0 = origin + point(px(x0), px((cy0 + 0.5).min(by0)));
        let top1 = origin + point(px(x1), px((cy1 + 0.5).min(by1)));
        let bot1 = origin + point(px(x1), px((by1 - 0.5).max(cy1)));
        let bot0 = origin + point(px(x0), px((by0 - 0.5).max(cy0)));
        let mut slice = Path::new(top0);
        slice.push_triangle((top0, top1, bot1), st);
        slice.push_triangle((top0, bot1, bot0), st);
        let col = if s > 0.0 {
            lit_col.opacity((s * 0.30).min(0.32))
        } else {
            shade_col.opacity((-s * 0.28).min(0.30))
        };
        window.paint_path(slice, col);
    }

    // 5. Delicate luminous rim light along the crest, smoothly faded to zero at
    // both rounded corners so the edges never show a hard white notch.
    let rim_peak = if light { 0.88 } else { 0.52 };
    let rim_col: Hsla = rgb(0xffffff).into();
    let ramp = ((n as f32 * 0.06).round() as usize).clamp(3, n / 4);
    let paint_rim_span = |start: usize, end: usize, alpha: f32, window: &mut Window| {
        if end <= start || alpha < 0.02 {
            return;
        }
        let mut pb = PathBuilder::stroke(px(0.8));
        trace_quadratic_crest(&mut pb, origin, &crest[start..=end], 0.35);
        if let Ok(path) = pb.build() {
            window.paint_path(path, rim_col.opacity(alpha));
        }
    };
    let steps = 4usize;
    for step in 0..steps {
        let a_lo = (step * ramp) / steps;
        let a_hi = ((step + 1) * ramp) / steps;
        let frac = (step as f32 + 0.5) / steps as f32;
        paint_rim_span(a_lo, a_hi, rim_peak * frac, window);

        let r_start = n - 1 - ramp;
        let b_lo = r_start + (step * ramp) / steps;
        let b_hi = r_start + ((step + 1) * ramp) / steps;
        paint_rim_span(b_lo, b_hi, rim_peak * (1.0 - frac), window);
    }
    paint_rim_span(ramp, n - 1 - ramp, rim_peak, window);

    // 6. Occasional crystalline ridge glints.
    if draw_sparkles {
        let spark_col: Hsla = if light {
            rgb(0xaac8eb).into()
        } else {
            rgb(0xffffff).into()
        };
        for s in &sim.sparkles {
            if s.bin >= n {
                continue;
            }
            let x = s.bin as f32 * bin_w;
            let y = corner_base_y(x, w, sim.radius) - sim.drift[s.bin] + s.y_offset;
            let phase = (PI * s.age / s.life).sin();
            let a = phase * phase;
            if a < 0.03 {
                continue;
            }
            let c = origin + point(px(x), px(y));
            let mut cross = PathBuilder::stroke(px(0.65));
            cross.move_to(c + point(px(-s.size), px(0.)));
            cross.line_to(c + point(px(s.size), px(0.)));
            cross.move_to(c + point(px(0.), px(-s.size)));
            cross.line_to(c + point(px(0.), px(s.size)));
            if let Ok(path) = cross.build() {
                window.paint_path(path, spark_col.opacity(a * 0.92));
            }
            window.paint_quad(
                fill(
                    Bounds::new(c - point(px(0.75), px(0.75)), size(px(1.5), px(1.5))),
                    spark_col.opacity(a),
                )
                .corner_radii(px(0.75)),
            );
        }
    }
}

fn trace_quadratic_crest(
    pb: &mut PathBuilder,
    origin: Point<Pixels>,
    pts: &[(f32, f32)],
    y_shift: f32,
) {
    if pts.is_empty() {
        return;
    }
    let at = |(x, y): (f32, f32)| origin + point(px(x), px(y + y_shift));
    pb.move_to(at(pts[0]));
    if pts.len() == 2 {
        pb.line_to(at(pts[1]));
        return;
    }
    for i in 1..(pts.len() - 1) {
        let ctrl = at(pts[i]);
        let mid = at((
            (pts[i].0 + pts[i + 1].0) * 0.5,
            (pts[i].1 + pts[i + 1].1) * 0.5,
        ));
        // GPUI's `curve_to` takes `(to, ctrl)`.
        pb.curve_to(mid, ctrl);
    }
    pb.line_to(at(pts[pts.len() - 1]));
}

fn paint_chunks(
    comp_bounds: Bounds<Pixels>,
    sim: &SnowSimulation,
    light: bool,
    window: &mut Window,
) {
    if sim.chunks.is_empty() {
        return;
    }
    let origin = comp_bounds.origin;
    let comp_h = comp_bounds.size.height.as_f32();
    let chunk_col: Hsla = if light {
        rgb(0xf4f8fc).into()
    } else {
        rgb(0xecf1f7).into()
    };
    for c in &sim.chunks {
        let fade = 1.0 - smoothstep(comp_h * 0.4, comp_h + CHUNK_FALL_SLACK, c.y);
        let alpha = 0.9 * fade;
        if alpha < 0.02 {
            continue;
        }
        let center = origin + point(px(c.x), px(c.y));
        let d = c.radius * 2.0;
        window.paint_quad(
            fill(
                Bounds::new(
                    center - point(px(c.radius), px(c.radius)),
                    size(px(d), px(d)),
                ),
                chunk_col.opacity(alpha),
            )
            .corner_radii(px(c.radius)),
        );
    }
}

fn paint_frost_interior(
    bounds: Bounds<Pixels>,
    inner_radius: f32,
    sim: &SnowSimulation,
    rime_cache: &RimeCache,
    light: bool,
    window: &mut Window,
) {
    let w = bounds.size.width.as_f32();
    let h = bounds.size.height.as_f32();
    let origin = bounds.origin;
    let intensity = sim.frost_intensity.clamp(0.0, 1.0);
    let fill_ratio = sim.fill_ratio();

    // 1. Grounding contact shadow directly under the top border, deeper beneath
    // thicker snow mounds and overhang lobes, plus a soft inset top lip shadow
    // clipped accurately to the composer's rounded corners.
    let shadow_alpha = if light { 0.13 } else { 0.34 };
    window.paint_inset_shadows(
        bounds,
        Corners::all(px(inner_radius)),
        &[BoxShadow {
            color: Hsla::black().opacity(shadow_alpha * 0.65 * fill_ratio.max(0.25)),
            offset: point(px(0.), px(5.5)),
            blur_radius: px(4.5),
            spread_radius: px(-3.5),
            inset: true,
        }],
    );

    let n = sim.drift.len();
    if n >= 4 {
        let bin_w = w / (n - 1) as f32;
        for &(depth_scale, alpha_mult) in &[(1.0f32, 0.28f32), (0.62, 0.32), (0.32, 0.36)] {
            let mut pb = PathBuilder::fill();
            let left_top_y = corner_base_y(0.0, w, inner_radius);
            pb.move_to(origin + point(px(0.0), px(left_top_y)));
            for i in 1..n {
                let x = i as f32 * bin_w;
                let top_y = corner_base_y(x, w, inner_radius);
                pb.line_to(origin + point(px(x), px(top_y)));
            }
            for i in (0..n).rev() {
                let x = i as f32 * bin_w;
                let top_y = corner_base_y(x, w, inner_radius);
                let dip = (1.0 + sim.drift[i] * 0.55 + sim.lobe_depth(x + 1.0) * 0.8) * depth_scale;
                pb.line_to(origin + point(px(x), px((top_y + dip).min(h * 0.35))));
            }
            pb.close();
            if let Ok(path) = pb.build() {
                window.paint_path(path, Hsla::black().opacity(shadow_alpha * alpha_mult));
            }
        }
    }

    if intensity <= 0.01 {
        return;
    }

    // 2. Soft radial corner frost glow in bottom-left and bottom-right corners,
    // built from nested rounded-corner-clipped circular arcs (no diagonal
    // polygon seams, no bleed outside the rounded corners).
    let glow_col: Hsla = if light {
        rgb(0x82aad7).into()
    } else {
        rgb(0xd2e1f5).into()
    };
    let glow_peak = if light { 0.10 } else { 0.075 } * intensity;
    paint_radial_corner_glow(
        origin,
        w,
        h,
        inner_radius,
        true,
        88.0,
        glow_col,
        glow_peak,
        window,
    );
    paint_radial_corner_glow(
        origin,
        w,
        h,
        inner_radius,
        false,
        68.0,
        glow_col,
        glow_peak,
        window,
    );

    // 3. Cached 60-degree branching corner rime (4 batched draw calls total).
    let ice_col: Hsla = if light {
        rgb(0x6892c4).into()
    } else {
        rgb(0xdeeafa).into()
    };
    let st = (point(0., 1.), point(0., 1.), point(0., 1.));
    for (depth, tris) in rime_cache.depth_tris.iter().enumerate() {
        if tris.is_empty() {
            continue;
        }
        let depth_alpha = 0.30 * 0.72f32.powi(depth as i32) * intensity;
        if depth_alpha < 0.01 {
            continue;
        }
        let p0 = origin + point(px(tris[0][0].0), px(tris[0][0].1));
        let mut path = Path::new(p0);
        for &[a, b, c] in tris {
            path.push_triangle(
                (
                    origin + point(px(a.0), px(a.1)),
                    origin + point(px(b.0), px(b.1)),
                    origin + point(px(c.0), px(c.1)),
                ),
                st,
            );
        }
        window.paint_path(path, ice_col.opacity(depth_alpha));
    }

    // 4. Sparse delicate ice crystal fringe hanging under deep snow (`h > 7px`).
    for fr in &sim.fringe {
        let x = fr.u * w;
        if x < inner_radius + 4.0 || x > w - inner_radius - 4.0 {
            continue;
        }
        let local_h = sim.drift_at(x + 1.0);
        let deep = ((local_h - 7.0) / 6.0).clamp(0.0, 1.0);
        if deep <= 0.0 {
            continue;
        }
        let len = (1.5 + local_h * 0.45) * fr.scale;
        let ex = x + fr.angle.sin() * len;
        let ey = fr.angle.cos() * len;
        let mx = x + (ex - x) * 0.5;
        let my = ey * 0.5;
        let bl = len * 0.35;
        let ba = fr.angle + fr.side * PI / 3.0;
        let mut pb = PathBuilder::stroke(px(0.5));
        pb.move_to(origin + point(px(x), px(0.0)));
        pb.line_to(origin + point(px(ex), px(ey)));
        pb.move_to(origin + point(px(mx), px(my)));
        pb.line_to(origin + point(px(mx + ba.sin() * bl), px(my + ba.cos() * bl)));
        if let Ok(path) = pb.build() {
            window.paint_path(path, ice_col.opacity(0.12 * deep * intensity));
        }
    }
}

/// Paints a smooth radial glow in either the bottom-left (`left = true`) or
/// bottom-right (`left = false`) corner, clipped accurately to the inner
/// rounded corner arc.
#[allow(clippy::too_many_arguments)]
fn paint_radial_corner_glow(
    origin: Point<Pixels>,
    w: f32,
    h: f32,
    inner_radius: f32,
    left: bool,
    max_radius: f32,
    color: Hsla,
    peak_alpha: f32,
    window: &mut Window,
) {
    let r_corner = inner_radius.min(w * 0.5).min(h * 0.5).max(0.0);
    let max_r = max_radius.min(w * 0.45).min(h * 0.92);
    if max_r <= r_corner + 2.0 || peak_alpha < 0.004 {
        return;
    }

    const RINGS: [f32; 6] = [1.0, 0.80, 0.62, 0.46, 0.32, 0.20];
    let step_alpha = peak_alpha / RINGS.len() as f32;

    for &frac in &RINGS {
        let rad = (max_r * frac).max(r_corner + 1.5);
        let mut pts: Vec<Point<Pixels>> = Vec::with_capacity(28);
        const ARC_STEPS: usize = 14;
        const CORNER_STEPS: usize = 6;
        if left {
            // Outer quarter-circle centered at `(0, h)` from top `(0, h - rad)` to right `(rad, h)`.
            for i in 0..=ARC_STEPS {
                let a = -PI * 0.5 + (i as f32 / ARC_STEPS as f32) * (PI * 0.5);
                let px_x = (a.cos() * rad).clamp(0.0, w);
                let px_y = (h + a.sin() * rad).clamp(0.0, h);
                pts.push(origin + point(px(px_x), px(px_y)));
            }
            // Close along the bottom edge and the inner bottom-left corner arc.
            for i in 0..=CORNER_STEPS {
                let a = PI * 0.5 + (i as f32 / CORNER_STEPS as f32) * (PI * 0.5);
                let cx = r_corner + a.cos() * r_corner;
                let cy = (h - r_corner) + a.sin() * r_corner;
                pts.push(origin + point(px(cx), px(cy)));
            }
        } else {
            // Outer quarter-circle centered at `(w, h)` from left `(w - rad, h)` to top `(w, h - rad)`.
            for i in 0..=ARC_STEPS {
                let a = PI + (i as f32 / ARC_STEPS as f32) * (PI * 0.5);
                let px_x = (w + a.cos() * rad).clamp(0.0, w);
                let px_y = (h + a.sin() * rad).clamp(0.0, h);
                pts.push(origin + point(px(px_x), px(px_y)));
            }
            // Close along the right edge and the inner bottom-right corner arc.
            for i in 0..=CORNER_STEPS {
                let a = (i as f32 / CORNER_STEPS as f32) * (PI * 0.5);
                let cx = (w - r_corner) + a.cos() * r_corner;
                let cy = (h - r_corner) + a.sin() * r_corner;
                pts.push(origin + point(px(cx), px(cy)));
            }
        }

        let mut pb = PathBuilder::fill();
        pb.add_polygon(&pts, true);
        if let Ok(path) = pb.build() {
            window.paint_path(path, color.opacity(step_alpha));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snow_accumulates_smoothly_within_cap_and_wraps_rounded_corners() {
        let mut sim = SnowSimulation::new(42, COMPOSER_RADIUS);
        let sky = SkyGeometry::strip(640.0, 84.0);
        sim.ensure_width(640.0);
        let initial_avg: f32 = sim.drift.iter().sum::<f32>() / sim.drift.len() as f32;
        let initial_frost = sim.frost_intensity;

        // Simulate 90 seconds of gentle winter snowfall at 30fps.
        for _ in 0..(90 * 30) {
            sim.step(1.0 / 30.0, sky);
        }

        let grown_avg: f32 = sim.drift.iter().sum::<f32>() / sim.drift.len() as f32;
        assert!(
            grown_avg > initial_avg + 0.8,
            "expected snowcap to accumulate: initial={initial_avg}, grown={grown_avg}"
        );
        for (i, (&h, &cap)) in sim.drift.iter().zip(sim.cap.iter()).enumerate() {
            assert!(
                h >= 0.0 && h <= cap + 1e-4 && h <= 16.5,
                "bin {i} out of bounds: h={h}, cap={cap}"
            );
        }
        // Extreme corner ends taper cleanly to zero while corner_base_y hugs the 12px arc.
        assert_eq!(sim.drift[0], 0.0);
        assert_eq!(sim.drift[sim.drift.len() - 1], 0.0);
        assert!((corner_base_y(0.0, 640.0, COMPOSER_RADIUS) - COMPOSER_RADIUS).abs() < 1e-3);
        assert!((corner_base_y(COMPOSER_RADIUS, 640.0, COMPOSER_RADIUS)).abs() < 1e-3);
        assert!((corner_base_y(320.0, 640.0, COMPOSER_RADIUS)).abs() < 1e-3);
        assert!((corner_base_y(640.0, 640.0, COMPOSER_RADIUS) - COMPOSER_RADIUS).abs() < 1e-3);

        // Adjacent bins stay gently sloped rather than jagged.
        let max_jump = sim.bin_w() * 0.9;
        for i in 0..(sim.drift.len() - 1) {
            assert!(
                (sim.drift[i] - sim.drift[i + 1]).abs() < max_jump,
                "steep jump between bins {i} and {}: {} vs {}",
                i + 1,
                sim.drift[i],
                sim.drift[i + 1]
            );
        }
        assert!(sim.frost_intensity > initial_frost);
        assert!(sim.frost_intensity <= 1.0);
    }

    #[test]
    fn overhang_lobes_only_appear_under_deep_snow_and_shake_removes_seventy_percent() {
        let mut sim = SnowSimulation::new(7, COMPOSER_RADIUS);
        sim.ensure_width(720.0);
        // Fill snow deep across the cap so overhang lobes emerge.
        for i in 0..sim.drift.len() {
            sim.drift[i] = sim.cap[i] * 0.92;
        }
        let deep_max_lobe = sim
            .lobes
            .iter()
            .map(|l| sim.lobe_depth(l.u * sim.cap_width))
            .fold(0.0f32, f32::max);
        assert!(
            deep_max_lobe > 0.5,
            "expected overhang lobes when snow is deep, got {deep_max_lobe}"
        );

        let before_sum: f32 = sim.drift.iter().sum();
        sim.shake(true);
        let after_sum: f32 = sim.drift.iter().sum();
        let kept_ratio = after_sum / before_sum;
        assert!(
            (kept_ratio - 0.30).abs() < 1e-3,
            "expected shake to remove ~70% of snowcap, kept={kept_ratio}"
        );
        assert!(
            !sim.chunks.is_empty(),
            "expected shake to spawn falling snow chunks"
        );
        assert!(sim.chunks.len() <= MAX_CHUNKS);

        // Shallow post-shake snow (~28% full, below the 45% threshold) has zero overhang.
        let shallow_max_lobe = sim
            .lobes
            .iter()
            .map(|l| sim.lobe_depth(l.u * sim.cap_width))
            .fold(0.0f32, f32::max);
        assert_eq!(
            shallow_max_lobe, 0.0,
            "overhang lobes should vanish after snow is shaken shallow"
        );
    }

    #[test]
    fn rime_stays_tucked_in_bottom_corners_away_from_controls_and_inside_rounded_rect() {
        let w = 680.0;
        let h = 84.0;
        let inner_r = COMPOSER_RADIUS - 1.0;
        let segments = build_rime_segments(w, h, inner_r);
        assert!(
            !segments.is_empty(),
            "expected crystalline corner rime segments"
        );
        for seg in &segments {
            assert!(
                inside_rounded_rect(seg.x0, seg.y0, w, h, inner_r)
                    && inside_rounded_rect(seg.x1, seg.y1, w, h, inner_r),
                "rime segment escaped rounded composer interior: {seg:?}"
            );
            // Must stay clear of the central text input and upper half of the composer.
            let in_bl = seg.x0 < 100.0 && seg.x1 < 100.0;
            let in_br = seg.x0 > w - 85.0 && seg.x1 > w - 85.0;
            assert!(
                in_bl || in_br,
                "rime segment drifted into central composer controls: {seg:?}"
            );
        }
    }

    #[test]
    fn six_crystal_variants_build_valid_unit_meshes() {
        let meshes = crystal_meshes();
        for (idx, mesh) in meshes.iter().enumerate() {
            assert!(
                mesh.tris.len() >= 24,
                "crystal variant {idx} has too few triangles: {}",
                mesh.tris.len()
            );
            for tri in &mesh.tris {
                for &(x, y) in tri {
                    assert!(
                        x.is_finite() && y.is_finite() && x.abs() <= 1.5 && y.abs() <= 1.5,
                        "crystal variant {idx} vertex out of unit bounds: ({x}, {y})"
                    );
                }
            }
        }
    }

    #[test]
    fn reduced_motion_settled_frame_has_no_flakes_glints_or_chunks() {
        let settled = SnowSimulation::settled(123, COMPOSER_RADIUS);
        assert!(settled.flakes.is_empty());
        assert!(settled.chunks.is_empty());
        assert!(settled.sparkles.is_empty());
        let avg: f32 = settled.drift.iter().sum::<f32>() / settled.drift.len() as f32;
        assert!(avg > 3.0, "expected calm settled snowcap, avg={avg}");
    }

    #[test]
    fn winter_theme_enables_composer_snow_and_restore_resets_it() {
        let mut prefs = crate::settings::Preferences::default();
        assert!(!prefs.composer_snow);
        prefs.apply_workspace_theme("winter".into());
        assert_eq!(prefs.workspace_theme, "winter");
        assert!(prefs.composer_snow);

        prefs.restore_appearance();
        assert_eq!(prefs.workspace_theme, "default");
        assert!(!prefs.composer_snow);
    }

    #[gpui::test]
    fn snow_backdrop_cap_and_frost_render_shake_and_respect_reduced_motion(
        cx: &mut gpui::TestAppContext,
    ) {
        struct Stage {
            snow: Entity<ComposerSnow>,
            backdrop: bool,
        }
        impl Render for Stage {
            fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
                let frost = self.snow.read(cx).frost_view();
                let backdrop = self.backdrop.then(|| {
                    self.snow
                        .read(cx)
                        .backdrop_view()
                        .cached(ComposerSnow::backdrop_placement())
                });
                div()
                    .relative()
                    .w(px(900.))
                    .h(px(420.))
                    .children(backdrop)
                    .child(
                        div()
                            .relative()
                            .mt(px(200.))
                            .mx(px(110.))
                            .h(px(84.))
                            .rounded(px(COMPOSER_RADIUS))
                            .child(frost.cached(ComposerSnow::frost_placement(COMPOSER_RADIUS)))
                            .child(self.snow.clone().cached(ComposerSnow::placement())),
                    )
            }
        }

        cx.update(|cx| cx.set_reduce_motion(false));
        let (stage, cx) = cx.add_window_view(|_, cx| {
            let snow = cx.new(|cx| ComposerSnow::new(2026, cx));
            snow.update(cx, |s, cx| s.configure(true, true, cx));
            Stage {
                snow,
                backdrop: true,
            }
        });
        cx.run_until_parked();
        cx.executor()
            .advance_clock(std::time::Duration::from_millis(120));
        cx.run_until_parked();

        let snow = stage.read_with(cx, |s, _| s.snow.clone());
        let before_shake: f32 = snow.read_with(cx, |s, _| {
            let engine = s.engine.lock().unwrap();
            let bounds = engine.composer_bounds.unwrap();
            assert_eq!(bounds.size.width, px(680.));
            assert_eq!(bounds.size.height, px(84.));
            assert!(engine.backdrop_bounds.is_some());
            assert!(engine.scattered_backdrop);
            engine.sim.drift.iter().sum()
        });
        assert!(before_shake > 100.0);

        // Sending a message shakes ~70% of the snowcap off into falling chunks.
        snow.update(cx, |s, cx| s.shake(cx));
        cx.executor()
            .advance_clock(std::time::Duration::from_millis(80));
        cx.run_until_parked();

        snow.read_with(cx, |s, _| {
            let engine = s.engine.lock().unwrap();
            let after_shake: f32 = engine.sim.drift.iter().sum();
            assert!(after_shake < before_shake * 0.45);
            assert!(!engine.sim.chunks.is_empty());
        });

        // Switch from empty-session backdrop to active-chat strip mode and render cleanly.
        stage.update(cx, |s, cx| {
            s.backdrop = false;
            s.snow
                .update(cx, |snow, cx| snow.configure(false, true, cx));
            cx.notify();
        });
        cx.executor()
            .advance_clock(std::time::Duration::from_millis(80));
        cx.run_until_parked();

        // Reduced motion renders cleanly without leasing the pulse clock.
        cx.update(|_, cx| cx.set_reduce_motion(true));
        stage.update(cx, |_, cx| cx.notify());
        cx.run_until_parked();
        cx.executor()
            .advance_clock(std::time::Duration::from_secs(2));
        cx.run_until_parked();
        cx.update(|_, cx| assert!(!crate::pulse::running(cx)));
    }
}
