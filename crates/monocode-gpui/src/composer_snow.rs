//! Gentle winter snowfall, accumulating snowdrift, and crystalline corner frost
//! around the composer.
use crate::{popover::AnchorSlot, theme};
use gpui::{
    AnyElement, Bounds, Context, Hsla, PathBuilder, Pixels, Point, Render, Window, canvas, div,
    fill, linear_color_stop, linear_gradient, point, prelude::*, px, rgb, size,
};
use std::{
    f32::consts::TAU,
    sync::{
        Arc,
        atomic::{AtomicU32, Ordering},
    },
    time::Instant,
};

/// Height of the localized snowfall strip above the composer's top border.
pub(crate) const SKY_HEIGHT: f32 = 136.;
/// Horizontal heightfield bins across the composer's top ledge.
const BINS: usize = 96;
/// Maximum snowdrift thickness resting on top of the composer.
const MAX_DRIFT: f32 = 10.5;
/// Matches the shared pulse clock's 30fps tick.
const TICK_MS: f64 = 1000. / 30.;
/// Inset from the composer's outer rounded corners (`COMPOSER_RADIUS = 12`).
const CORNER_INSET: f32 = 9.;
/// Minimum starting frost intensity before snow fully accumulates.
const BASE_FROST: f32 = 0.38;

#[derive(Clone, Copy, Debug)]
struct Flake {
    x_norm: f32,
    y: f32,
    radius: f32,
    vy: f32,
    vx_drift: f32,
    sway_amp: f32,
    sway_freq: f32,
    sway_phase: f32,
    base_alpha: f32,
}

#[derive(Clone, Debug)]
struct SnowSimulation {
    rng: u64,
    flakes: Vec<Flake>,
    drift: [f32; BINS],
    cap: [f32; BINS],
    elapsed: f32,
}

impl SnowSimulation {
    fn new(seed: u64) -> Self {
        let mut rng = if seed == 0 { 0x9e37_79b9_7f4a_7c15 } else { seed };
        let cap = build_drift_caps(&mut rng);
        let mut drift = [0.0f32; BINS];
        // A whisper-light initial dusting so snow is immediately recognizable
        // without waiting a minute, while leaving plenty of room to grow.
        for i in 0..BINS {
            let u = bin_u(i);
            let env = edge_envelope(u);
            let wave = 0.5
                + 0.28 * (u * TAU * 3.0 + 0.6).sin()
                + 0.22 * (u * TAU * 7.0 + 1.9).cos();
            drift[i] = (0.65 + wave * 1.15) * env;
            drift[i] = drift[i].min(cap[i]);
        }
        let mut sim = Self {
            rng,
            flakes: Vec::with_capacity(42),
            drift,
            cap,
            elapsed: 0.0,
        };
        for _ in 0..32 {
            let mut flake = sim.spawn_flake();
            flake.y = sim.rand_f32() * SKY_HEIGHT;
            sim.flakes.push(flake);
        }
        sim
    }

    /// A calm, pre-settled winter frame for `prefers-reduced-motion`.
    fn settled(seed: u64) -> Self {
        let mut sim = Self::new(seed);
        for i in 0..BINS {
            let u = bin_u(i);
            let wave = 0.62
                + 0.14 * (u * TAU * 2.5 + 0.4).sin()
                + 0.09 * (u * TAU * 6.0 + 2.1).cos();
            sim.drift[i] = (sim.cap[i] * wave).min(sim.cap[i]);
        }
        sim
    }

    fn rand_u64(&mut self) -> u64 {
        let mut x = self.rng;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.rng = x;
        x
    }

    fn rand_f32(&mut self) -> f32 {
        ((self.rand_u64() >> 40) as f32) / ((1u32 << 24) as f32)
    }

    fn spawn_flake(&mut self) -> Flake {
        // Depth layering: smaller flakes fall slower and sit softer in the distance.
        let depth = self.rand_f32();
        let radius = 0.85 + depth * 1.2;
        let vy = 11.0 + depth * 12.0;
        let vx_drift = (self.rand_f32() - 0.46) * 6.0;
        let sway_amp = 4.0 + self.rand_f32() * 7.5;
        let sway_freq = 0.35 + self.rand_f32() * 0.45;
        let sway_phase = self.rand_f32() * TAU;
        let base_alpha = 0.28 + depth * 0.52;
        Flake {
            x_norm: 0.02 + self.rand_f32() * 0.96,
            y: self.rand_f32() * 14.0,
            radius,
            vy,
            vx_drift,
            sway_amp,
            sway_freq,
            sway_phase,
            base_alpha,
        }
    }

    fn step(&mut self, dt: f32, width: f32) {
        let dt = dt.clamp(0.0, 0.05);
        if dt <= 0.0 {
            return;
        }
        let width = width.max(220.0);
        self.elapsed += dt;

        let desired = ((width / 22.0).round() as usize).clamp(18, 40);
        while self.flakes.len() < desired {
            let mut flake = self.spawn_flake();
            flake.y = self.rand_f32() * SKY_HEIGHT;
            self.flakes.push(flake);
        }
        if self.flakes.len() > desired {
            self.flakes.truncate(desired);
        }

        let elapsed = self.elapsed;
        let mut landings: Vec<(f32, f32)> = Vec::new();
        for i in 0..self.flakes.len() {
            let f = &mut self.flakes[i];
            f.y += f.vy * dt;
            f.x_norm += (f.vx_drift * dt) / width;
            if f.x_norm < 0.015 {
                f.x_norm += 0.97;
            } else if f.x_norm > 0.985 {
                f.x_norm -= 0.97;
            }
            let x_px = f.x_norm * width + (elapsed * f.sway_freq + f.sway_phase).sin() * f.sway_amp;
            let u = (x_px / width).clamp(0.0, 1.0);
            let surface_y = SKY_HEIGHT - sample_drift(&self.drift, u);
            if f.y >= surface_y {
                landings.push((u, f.radius));
                self.flakes[i] = self.spawn_flake();
            }
        }

        for (u, radius) in landings {
            self.deposit(u, radius);
        }
        self.relax_drift();
    }

    fn deposit(&mut self, u: f32, radius: f32) {
        let center = (u * (BINS - 1) as f32).round() as isize;
        // Soft Gaussian puff so landed snow forms gentle organic hills.
        const KERNEL: [f32; 7] = [0.16, 0.45, 0.86, 1.0, 0.86, 0.45, 0.16];
        let amount = radius * 0.24;
        for (offset, weight) in KERNEL.iter().enumerate() {
            let idx = center + offset as isize - 3;
            if idx >= 0 && (idx as usize) < BINS {
                let i = idx as usize;
                let next = self.drift[i] + amount * weight * edge_envelope(bin_u(i));
                self.drift[i] = next.min(self.cap[i]);
            }
        }
    }

    fn relax_drift(&mut self) {
        // Gentle angle-of-repose diffusion keeps mounds smooth and natural.
        const MAX_SLOPE: f32 = 0.42;
        for _ in 0..2 {
            for i in 0..(BINS - 1) {
                let diff = self.drift[i] - self.drift[i + 1];
                if diff.abs() > MAX_SLOPE {
                    let transfer = (diff.abs() - MAX_SLOPE) * 0.34 * diff.signum();
                    self.drift[i] = (self.drift[i] - transfer).clamp(0.0, self.cap[i]);
                    self.drift[i + 1] = (self.drift[i + 1] + transfer).clamp(0.0, self.cap[i + 1]);
                }
            }
        }
    }

    fn frost_intensity(&self) -> f32 {
        let start = BINS / 6;
        let end = BINS - start;
        let mut sum = 0.0f32;
        let mut cap_sum = 0.0f32;
        for i in start..end {
            sum += self.drift[i];
            cap_sum += self.cap[i];
        }
        let ratio = if cap_sum > 0.0 {
            (sum / cap_sum).clamp(0.0, 1.0)
        } else {
            0.0
        };
        (BASE_FROST + ratio * (1.0 - BASE_FROST)).clamp(BASE_FROST, 1.0)
    }
}

fn bin_u(i: usize) -> f32 {
    i as f32 / (BINS - 1) as f32
}

/// Smoothly tapers snow thickness to zero at the composer's rounded corners.
fn edge_envelope(u: f32) -> f32 {
    let left = smoothstep(0.0, 0.055, u);
    let right = smoothstep(0.0, 0.055, 1.0 - u);
    left * right
}

fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

fn build_drift_caps(rng: &mut u64) -> [f32; BINS] {
    let mut next = || -> f32 {
        let mut x = *rng;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        *rng = x;
        ((x >> 40) as f32) / ((1u32 << 24) as f32)
    };
    let phase_a = next() * TAU;
    let phase_b = next() * TAU;
    let mut cap = [0.0f32; BINS];
    for i in 0..BINS {
        let u = bin_u(i);
        let variation = 0.90
            + 0.07 * (u * TAU * 2.0 + phase_a).sin()
            + 0.05 * (u * TAU * 5.0 + phase_b).cos();
        cap[i] = MAX_DRIFT * variation * edge_envelope(u);
    }
    cap
}

fn sample_drift(drift: &[f32; BINS], u: f32) -> f32 {
    let pos = u.clamp(0.0, 1.0) * (BINS - 1) as f32;
    let lo = pos.floor() as usize;
    let hi = (lo + 1).min(BINS - 1);
    let t = pos - lo as f32;
    drift[lo] * (1.0 - t) + drift[hi] * t
}

/// Live snowfall + accumulating snowdrift view mounted directly above a composer.
pub(crate) struct ComposerSnow {
    anchor: AnchorSlot,
    sim: SnowSimulation,
    settled: SnowSimulation,
    started: Instant,
    stepped: Option<u64>,
    frost_bits: Arc<AtomicU32>,
}

impl ComposerSnow {
    pub(crate) fn new(seed: u64) -> Self {
        let sim = SnowSimulation::new(seed);
        let settled = SnowSimulation::settled(seed ^ 0x517c_c1b7_2722_0a95);
        let initial_frost = sim.frost_intensity();
        Self {
            anchor: AnchorSlot::default(),
            sim,
            settled,
            started: Instant::now(),
            stepped: None,
            frost_bits: Arc::new(AtomicU32::new(initial_frost.to_bits())),
        }
    }

    pub(crate) fn frost_handle(&self) -> Arc<AtomicU32> {
        self.frost_bits.clone()
    }

    /// Strip directly above the composer box, overlapping its top border by 2px
    /// so the snowdrift sits flush without any hairline seam.
    pub(crate) fn placement() -> gpui::StyleRefinement {
        gpui::StyleRefinement::default()
            .absolute()
            .left_0()
            .right_0()
            .top(px(-SKY_HEIGHT))
            .h(px(SKY_HEIGHT + 2.))
    }
}

impl Render for ComposerSnow {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let bounds = self.anchor.get().unwrap_or_default();
        let width = bounds.size.width.as_f32();
        let reduced = cx.reduce_motion();

        let (flakes, drift, elapsed) = if reduced {
            self.frost_bits
                .store(self.settled.frost_intensity().to_bits(), Ordering::Relaxed);
            (
                self.settled.flakes.clone(),
                self.settled.drift,
                self.settled.elapsed,
            )
        } else {
            let tick = (self.started.elapsed().as_secs_f64() * 1000. / TICK_MS) as u64;
            if let Some(prev) = self.stepped {
                if tick > prev {
                    // Cap catch-up steps so waking from sleep or switching tabs
                    // never dumps a sudden wall of snow in one frame.
                    let steps = (tick - prev).min(3);
                    for _ in 0..steps {
                        self.sim.step((TICK_MS / 1000.) as f32, width);
                    }
                    self.stepped = Some(tick);
                }
            } else {
                self.stepped = Some(tick);
            }
            self.frost_bits
                .store(self.sim.frost_intensity().to_bits(), Ordering::Relaxed);
            crate::pulse::request(crate::pulse::Rate::Smooth, window, cx);
            (self.sim.flakes.clone(), self.sim.drift, self.sim.elapsed)
        };

        let light = theme::is_light();
        div().size_full().child(self.anchor.probe()).child(
            canvas(
                |_, _, _| {},
                move |bounds, _, window, _| {
                    paint_snow_sky(bounds, &flakes, &drift, elapsed, light, window);
                },
            )
            .size_full(),
        )
    }
}

fn paint_snow_sky(
    bounds: Bounds<Pixels>,
    flakes: &[Flake],
    drift: &[f32; BINS],
    elapsed: f32,
    light: bool,
    window: &mut Window,
) {
    let width = bounds.size.width.as_f32();
    if width <= CORNER_INSET * 2. + 8. {
        return;
    }

    // 1. Gentle snowflakes drifting in the localized zone above the composer.
    let flake_base: Hsla = if light {
        rgb(0x7aa6cf).into()
    } else {
        rgb(0xf4f8ff).into()
    };
    let halo_base: Hsla = if light {
        rgb(0xb4d3ef).into()
    } else {
        rgb(0xdbeafe).into()
    };

    for f in flakes {
        let x = f.x_norm * width + (elapsed * f.sway_freq + f.sway_phase).sin() * f.sway_amp;
        if x < 2.0 || x > width - 2.0 {
            continue;
        }
        let top_fade = smoothstep(0.0, SKY_HEIGHT * 0.44, f.y);
        let side_fade = smoothstep(0.0, 18.0, x) * smoothstep(0.0, 18.0, width - x);
        let alpha = f.base_alpha * top_fade * side_fade * if light { 0.65 } else { 0.92 };
        if alpha < 0.02 {
            continue;
        }
        // Soft atmospheric halo on slightly nearer flakes.
        if f.radius >= 1.45 {
            let hr = f.radius * 1.9;
            let mut halo = halo_base;
            halo.a = alpha * if light { 0.14 } else { 0.18 };
            window.paint_quad(
                fill(
                    Bounds::new(
                        bounds.origin + point(px(x - hr), px(f.y - hr)),
                        size(px(hr * 2.), px(hr * 2.)),
                    ),
                    halo,
                )
                .corner_radii(px(hr)),
            );
        }
        let mut color = flake_base;
        color.a = alpha;
        let d = f.radius * 2.0;
        window.paint_quad(
            fill(
                Bounds::new(
                    bounds.origin + point(px(x - f.radius), px(f.y - f.radius)),
                    size(px(d), px(d)),
                ),
                color,
            )
            .corner_radii(px(f.radius)),
        );
    }

    // 2. Accumulating snowdrift hugging the composer's top rounded border.
    let left_x = CORNER_INSET;
    let right_x = width - CORNER_INSET;
    let span = right_x - left_x;
    let base_y = SKY_HEIGHT + 1.5;

    let mut crest: Vec<Point<Pixels>> = Vec::with_capacity(BINS);
    let mut polygon: Vec<Point<Pixels>> = Vec::with_capacity(BINS + 2);
    polygon.push(bounds.origin + point(px(left_x), px(base_y)));
    for i in 0..BINS {
        let u = bin_u(i);
        let x = left_x + u * span;
        let h = drift[i];
        let pt = bounds.origin + point(px(x), px(base_y - h));
        crest.push(pt);
        polygon.push(pt);
    }
    polygon.push(bounds.origin + point(px(right_x), px(base_y)));

    // Subtle soft ambient shadow directly along the ledge in light mode so
    // crisp white snow reads cleanly against light surfaces.
    if light {
        let mut rim_poly = Vec::with_capacity(BINS + 2);
        rim_poly.push(bounds.origin + point(px(left_x - 0.5), px(base_y)));
        for i in 0..BINS {
            let u = bin_u(i);
            let x = left_x + u * span;
            let h = (drift[i] + 0.9).min(MAX_DRIFT + 1.0);
            rim_poly.push(bounds.origin + point(px(x), px(base_y - h)));
        }
        rim_poly.push(bounds.origin + point(px(right_x + 0.5), px(base_y)));
        let mut shadow = PathBuilder::fill();
        shadow.add_polygon(&rim_poly, true);
        if let Ok(path) = shadow.build() {
            let mut tint: Hsla = rgb(0x8bb0d6).into();
            tint.a = 0.28;
            window.paint_path(path, tint);
        }
    }

    // Main snowbank body with vertical top-lit gradient (crisp snow white on
    // top, cool pale glacier shadow at the composer edge).
    let mut body = PathBuilder::fill();
    body.add_polygon(&polygon, true);
    if let Ok(path) = body.build() {
        let (snow_top, snow_bottom): (Hsla, Hsla) = if light {
            (rgb(0xffffff).into(), rgb(0xdde9f7).into())
        } else {
            (rgb(0xf8fbff).into(), rgb(0xcfdcf0).into())
        };
        window.paint_path(
            path,
            linear_gradient(
                180.,
                linear_color_stop(snow_top, 0.),
                linear_color_stop(snow_bottom, 1.),
            ),
        );
    }

    // Delicate luminous crest stroke catching light along the drift ridge.
    if crest.len() >= 2 {
        let mut ridge = PathBuilder::stroke(px(1.0));
        ridge.move_to(crest[0]);
        for pt in &crest[1..] {
            ridge.line_to(*pt);
        }
        if let Ok(path) = ridge.build() {
            let mut sheen: Hsla = rgb(0xffffff).into();
            sheen.a = if light { 0.85 } else { 0.72 };
            window.paint_path(path, sheen);
        }
    }
}

/// Delicate frosted-glass corner ice veins and crystal haze painted inside
/// `#composer-box`, keeping the central input area completely unobstructed.
pub(crate) fn frost_overlay(radius: f32, frost_bits: Arc<AtomicU32>) -> AnyElement {
    div()
        .absolute()
        .inset(px(1.))
        .rounded(px((radius - 1.).max(0.)))
        .overflow_hidden()
        .child(
            canvas(
                |_, _, _| {},
                move |bounds, _, window, _| {
                    let intensity =
                        f32::from_bits(frost_bits.load(Ordering::Relaxed)).clamp(0.0, 1.0);
                    paint_corner_frost(bounds, intensity, theme::is_light(), window);
                },
            )
            .size_full(),
        )
        .into_any_element()
}

fn paint_corner_frost(
    bounds: Bounds<Pixels>,
    intensity: f32,
    light: bool,
    window: &mut Window,
) {
    let w = bounds.size.width.as_f32();
    let h = bounds.size.height.as_f32();
    if w < 80. || h < 44. || intensity <= 0.01 {
        return;
    }
    let origin = bounds.origin;
    let frost_tint: Hsla = if light {
        rgb(0x8bb6df).into()
    } else {
        rgb(0xdcebff).into()
    };
    let crystal_tint: Hsla = if light {
        rgb(0x72a3d4).into()
    } else {
        rgb(0xeef6ff).into()
    };
    let alpha_scale = intensity * if light { 0.82 } else { 1.0 };

    // 1. Whisper-thin icy rim sheen along the top inner border under the snowdrift.
    let mut top_rim = frost_tint;
    top_rim.a = 0.11 * alpha_scale;
    window.paint_quad(fill(
        Bounds::new(origin, size(px(w), px(2.0))),
        linear_gradient(
            180.,
            linear_color_stop(top_rim, 0.),
            linear_color_stop(top_rim.opacity(0.), 1.),
        ),
    ));

    // 2. Soft frosted haze in the bottom-left and top-right/right corners,
    // staying strictly at the outer corners so input text stays crisp.
    let bl_w = (w * 0.24).clamp(64.0, 150.0);
    let bl_h = (h * 0.72).clamp(38.0, 74.0);
    paint_corner_haze(
        origin,
        &[
            (0.0, h),
            (0.0, h - bl_h),
            (bl_w * 0.34, h - bl_h * 0.45),
            (bl_w, h),
        ],
        45.,
        frost_tint.opacity(0.11 * alpha_scale),
        frost_tint.opacity(0.0),
        window,
    );

    let tr_w = (w * 0.28).clamp(80.0, 190.0);
    let tr_h = (h * 0.88).clamp(46.0, 92.0);
    paint_corner_haze(
        origin,
        &[
            (w, 0.0),
            (w - tr_w, 0.0),
            (w - tr_w * 0.42, tr_h * 0.48),
            (w, tr_h),
        ],
        225.,
        frost_tint.opacity(0.13 * alpha_scale),
        frost_tint.opacity(0.0),
        window,
    );

    // 3. Delicate crystalline ice veins branching from bottom-left and right corners.
    // Normalized coordinates anchored to each corner so they look crisp at every composer size.
    const BL_VEINS: &[(f32, f32, f32, f32, f32)] = &[
        (0.0, 1.0, 0.42, 0.56, 0.18),
        (0.0, 0.84, 0.28, 0.42, 0.14),
        (0.06, 1.0, 0.58, 0.78, 0.16),
        (0.18, 0.78, 0.36, 0.66, 0.12),
        (0.14, 0.68, 0.22, 0.46, 0.11),
        (0.28, 0.88, 0.50, 0.86, 0.10),
        (0.02, 0.66, 0.18, 0.30, 0.10),
    ];
    for &(x0, y0, x1, y1, a) in BL_VEINS {
        let p0 = origin + point(px(x0 * bl_w), px(h - (1.0 - y0) * bl_h));
        let p1 = origin + point(px(x1 * bl_w), px(h - (1.0 - y1) * bl_h));
        paint_vein(p0, p1, 0.75, crystal_tint.opacity(a * alpha_scale), window);
    }

    const TR_VEINS: &[(f32, f32, f32, f32, f32)] = &[
        (1.0, 0.0, 0.52, 0.42, 0.19),
        (0.86, 0.0, 0.42, 0.28, 0.15),
        (1.0, 0.18, 0.64, 0.62, 0.16),
        (0.74, 0.16, 0.56, 0.36, 0.13),
        (0.84, 0.24, 0.66, 0.52, 0.12),
        (0.68, 0.04, 0.46, 0.16, 0.11),
        (0.96, 0.42, 0.74, 0.76, 0.11),
        (0.88, 0.58, 0.78, 0.86, 0.09),
        (0.56, 0.0, 0.32, 0.14, 0.09),
    ];
    for &(x0, y0, x1, y1, a) in TR_VEINS {
        let p0 = origin + point(px(w - (1.0 - x0) * tr_w), px(y0 * tr_h));
        let p1 = origin + point(px(w - (1.0 - x1) * tr_w), px(y1 * tr_h));
        paint_vein(p0, p1, 0.75, crystal_tint.opacity(a * alpha_scale), window);
    }

    // 4. Fine crystalline frost dust clustered near the frosted corners.
    const SPECKS: &[(bool, f32, f32, f32, f32)] = &[
        (true, 0.06, 0.90, 1.2, 0.24),
        (true, 0.12, 0.82, 1.0, 0.20),
        (true, 0.09, 0.72, 1.1, 0.18),
        (true, 0.19, 0.92, 1.3, 0.22),
        (true, 0.26, 0.86, 1.0, 0.16),
        (true, 0.33, 0.93, 1.1, 0.14),
        (true, 0.05, 0.58, 1.0, 0.14),
        (true, 0.21, 0.74, 0.9, 0.15),
        (false, 0.94, 0.10, 1.3, 0.26),
        (false, 0.88, 0.18, 1.1, 0.22),
        (false, 0.80, 0.08, 1.0, 0.20),
        (false, 0.72, 0.16, 1.1, 0.16),
        (false, 0.91, 0.32, 1.2, 0.19),
        (false, 0.83, 0.38, 1.0, 0.15),
        (false, 0.95, 0.48, 1.1, 0.16),
        (false, 0.76, 0.28, 0.9, 0.14),
        (false, 0.62, 0.07, 1.0, 0.13),
        (false, 0.89, 0.62, 1.0, 0.12),
    ];
    for &(bottom_left, ux, uy, side, a) in SPECKS {
        let (sx, sy) = if bottom_left {
            (ux * bl_w, h - (1.0 - uy) * bl_h)
        } else {
            (w - (1.0 - ux) * tr_w, uy * tr_h)
        };
        window.paint_quad(
            fill(
                Bounds::new(origin + point(px(sx), px(sy)), size(px(side), px(side))),
                crystal_tint.opacity(a * alpha_scale),
            )
            .corner_radii(px(side * 0.5)),
        );
    }
}

fn paint_corner_haze(
    origin: Point<Pixels>,
    pts: &[(f32, f32)],
    angle: f32,
    from: Hsla,
    to: Hsla,
    window: &mut Window,
) {
    let poly: Vec<Point<Pixels>> = pts
        .iter()
        .map(|&(x, y)| origin + point(px(x), px(y)))
        .collect();
    let mut path = PathBuilder::fill();
    path.add_polygon(&poly, true);
    if let Ok(built) = path.build() {
        window.paint_path(
            built,
            linear_gradient(
                angle,
                linear_color_stop(from, 0.),
                linear_color_stop(to, 1.),
            ),
        );
    }
}

fn paint_vein(
    p0: Point<Pixels>,
    p1: Point<Pixels>,
    width: f32,
    color: Hsla,
    window: &mut Window,
) {
    let mut path = PathBuilder::stroke(px(width));
    path.move_to(p0);
    path.line_to(p1);
    if let Ok(built) = path.build() {
        window.paint_path(built, color);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snow_accumulates_smoothly_within_cap_and_tapers_at_corners() {
        let mut sim = SnowSimulation::new(42);
        let initial_avg: f32 = sim.drift.iter().sum::<f32>() / BINS as f32;
        let initial_frost = sim.frost_intensity();

        // Simulate 90 seconds of gentle snowfall at 30fps.
        for _ in 0..(90 * 30) {
            sim.step(1.0 / 30.0, 640.0);
        }

        let grown_avg: f32 = sim.drift.iter().sum::<f32>() / BINS as f32;
        assert!(
            grown_avg > initial_avg + 1.0,
            "expected snowdrift to accumulate: initial={initial_avg}, grown={grown_avg}"
        );
        for (i, (&h, &cap)) in sim.drift.iter().zip(sim.cap.iter()).enumerate() {
            assert!(
                h >= 0.0 && h <= cap + 1e-4 && h <= MAX_DRIFT * 1.05,
                "bin {i} out of bounds: h={h}, cap={cap}"
            );
        }
        // Corner ends taper cleanly to zero so snow hugs the rounded border.
        assert_eq!(sim.drift[0], 0.0);
        assert_eq!(sim.drift[BINS - 1], 0.0);
        // Adjacent bins stay gently sloped rather than jagged.
        for i in 0..(BINS - 1) {
            assert!(
                (sim.drift[i] - sim.drift[i + 1]).abs() < 1.5,
                "steep jump between bins {i} and {}: {} vs {}",
                i + 1,
                sim.drift[i],
                sim.drift[i + 1]
            );
        }
        let final_frost = sim.frost_intensity();
        assert!(final_frost > initial_frost);
        assert!(final_frost <= 1.0);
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
}
