use super::{roster::CAST, *};
use std::collections::HashSet;

#[test]
fn every_palette_power_and_filter_is_distinct() {
    let unique = |ids: Vec<&str>| ids.iter().copied().collect::<HashSet<_>>().len();
    assert_eq!(
        unique(choices().map(|(id, _)| id).collect()),
        CAST.len() + 3
    );
    assert_eq!(
        unique(choices().map(|(_, name)| name).collect()),
        CAST.len() + 3
    );
    assert_eq!(
        CAST.map(|h| (h.primary, h.shade, h.glow))
            .into_iter()
            .collect::<HashSet<_>>()
            .len(),
        CAST.len()
    );
    assert_eq!(
        CAST.map(|h| h.power)
            .into_iter()
            .collect::<HashSet<_>>()
            .len(),
        CAST.len()
    );
    assert_eq!(Filter::parse("old-project-mascot").id(), "all");
    for (id, _) in choices() {
        let filter = Filter::parse(id);
        let count = match id {
            "all" => 12,
            "avengers-doomsday" | "justice-league" => 6,
            _ => 1,
        };
        let mut seen = HashSet::new();
        for i in 0..count {
            let hero = filter.pick(i);
            assert!(id == "all" || id == hero.team || id == hero.id);
            assert!(seen.insert(hero.id));
        }
        assert_eq!(filter.pick(0), filter.pick(count));
    }
}

#[test]
fn patrols_clear_obstacles_bank_across_the_pane_and_land_at_every_width() {
    for hero in CAST {
        for width in [240_f32, 300., 680., 1800., 2400.] {
            let w = width.min(680.) - 20.;
            let margin = (width - w) * 0.5;
            let obstacle = Obstacle {
                left: w * 0.5 - 18.,
                right: w * 0.5 + 18.,
                height: 42.,
            };
            let stage = Stage {
                width: w,
                left: -margin,
                right: w + margin,
                height: 480.,
                obstacle: Some(obstacle),
            };
            for seed in [0, 2] {
                let mut patrol = Patrol::new(Filter::parse(hero.id), seed, true, false);
                let (mut high, mut left, mut right) = (0_f32, w, 0_f32);
                let (mut jumped, mut landed, mut swept) = (false, false, false);
                for _ in 0..280 {
                    let Some(frame) = patrol.step(1. / 30.) else {
                        break;
                    };
                    let pose = frame.pose(stage, frame.time);
                    assert_eq!(hero, frame.hero);
                    assert!((stage.left + 19. ..=stage.right - 19.).contains(&pose.x));
                    assert!((0. ..=stage.height - 54.).contains(&pose.lift));
                    assert!((0. ..=w).contains(&pose.target));
                    assert!((0. ..=1.).contains(&pose.attack));
                    assert!((0. ..=1.).contains(&frame.opacity));
                    if (obstacle.left..=obstacle.right).contains(&pose.x) {
                        assert!(pose.lift >= obstacle.height);
                        jumped |= pose.flight == 0.;
                    }
                    high = high.max(pose.lift);
                    left = left.min(pose.x);
                    right = right.max(pose.x);
                    landed |= high > 200. && pose.lift < 1.;
                    swept |= pose.attack > 0.9 && pose.flight == 0.;
                    let resized = frame.pose(
                        Stage {
                            width: 220.,
                            left: -10.,
                            right: 230.,
                            height: 50.,
                            obstacle: None,
                        },
                        frame.time,
                    );
                    assert!((0. ..=220.).contains(&resized.x) && resized.lift == 0.);
                }
                assert!(
                    high > 200. && left < stage.left + 36. && right > stage.right - 36.,
                    "{}",
                    hero.id
                );
                assert!(jumped && landed && swept, "{} {width}", hero.id);
            }
        }
    }
}

#[test]
fn runs_rotate_without_restarting_on_tokens_and_idle_snow_can_wake() {
    let all = Filter::parse("all");
    let mut patrol = Patrol::new(all, 0, true, false);
    let mut seen = HashSet::new();
    for _ in 0..3400 {
        assert!(!patrol.configure(all, true, false));
        if let Some(frame) = patrol.step(1. / 30.) {
            seen.insert(frame.hero.id);
            assert!(!patrol.step(0.).unwrap().advanced());
        }
    }
    assert_eq!(seen.len(), CAST.len());
    patrol.configure(all, false, false);
    for _ in 0..12 {
        patrol.step(1. / 30.);
    }
    assert!(!patrol.active());
    patrol.configure(all, false, true);
    assert!(patrol.step(0.1).is_some());
    for _ in 0..100 {
        patrol.step(0.1);
    }
    assert!(patrol.step(0.1).is_none());
    patrol.configure(all, true, true);
    assert!(patrol.step(0.1).is_some());
    patrol.configure(Filter::parse("thor"), true, false);
    assert_eq!(patrol.step(0.1).unwrap().hero.id, "thor");
}

#[gpui::test]
fn every_power_sequence_paints_at_fractional_scale(cx: &mut gpui::TestAppContext) {
    use gpui::{Context, Render, Window, canvas, point, prelude::*, px};
    struct Gallery;
    impl Render for Gallery {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            canvas(
                |_, _, _| {},
                |_, _, window, cx| {
                    let stage = Stage {
                        width: 240.,
                        left: 0.,
                        right: 240.,
                        height: 180.,
                        obstacle: None,
                    };
                    for (i, hero) in CAST.into_iter().enumerate() {
                        let mut patrol = Patrol::new(Filter::parse(hero.id), i, true, false);
                        for dt in [0.55, 3.15, 3.4] {
                            let frame = patrol.step(dt).unwrap();
                            paint(frame, stage, point(px(0.), px(200.)), None, window, cx);
                        }
                    }
                },
            )
            .size_full()
        }
    }
    for theme in ["light", "dark"] {
        let preferences = crate::settings::Preferences {
            theme: theme.into(),
            ..Default::default()
        };
        crate::theme::configure(&preferences, false);
        let (_, visual) = cx.add_window_view(|window, _| {
            window.set_scale_factor(1.5);
            Gallery
        });
        visual.run_until_parked();
        visual.update(|window, _| {
            let quads = window.painted_quads();
            assert!(quads.len() > 500);
            let cards: Vec<_> = quads
                .iter()
                .filter(|q| q.background.as_solid() == Some(gpui::rgb(0xfbfdff).into()))
                .collect();
            assert_eq!(cards.len(), CAST.len());
            let scale = window.scale_factor();
            for card in cards {
                assert!(card.bounds.left().0 >= 8. * scale);
                assert!(card.bounds.right().0 <= (240. - 8.) * scale);
                assert!(card.bounds.top().0 >= (200. - 180. + 6.) * scale);
                assert!(card.bounds.bottom().0 <= (200. - 36.) * scale);
            }
        });
    }
}

#[test]
fn all_heroes_have_three_complete_palette_checked_frames() {
    assert_eq!(artwork::GRID, 24);
    assert_eq!(artwork::SPRITES.len(), CAST.len());
    for hero in CAST {
        let sprite = artwork::sprite_for(hero.id);
        assert_eq!(sprite.id, hero.id, "missing sprite for {}", hero.name);
        let mut keys = HashSet::new();
        for &(key, color) in sprite.palette {
            assert!(
                keys.insert(key) && key != b'.' && color <= 0xffffff,
                "invalid palette for {}",
                hero.id
            );
        }
        for (name, frame) in [
            ("run_a", sprite.run_a),
            ("run_b", sprite.run_b),
            ("fly", sprite.fly),
        ] {
            assert!(frame.iter().any(|row| row.bytes().any(|b| b != b'.')));
            for (y, row) in frame.iter().enumerate() {
                assert_eq!(row.len(), 24, "{} {name} row {y}", hero.id);
                for key in row.bytes().filter(|&key| key != b'.') {
                    assert!(
                        sprite.color(key).is_some(),
                        "{} {name} row {y} missing color {}",
                        hero.id,
                        key as char
                    );
                }
            }
        }
        assert_ne!(sprite.run_a, sprite.run_b);
        assert_ne!(sprite.run_a, sprite.fly);
    }
}

#[gpui::test]
fn mirrored_color_runs_share_snapped_edges(cx: &mut gpui::TestAppContext) {
    use gpui::{Context, Render, Window, canvas, point, prelude::*, px};
    struct Pair;
    impl Render for Pair {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            canvas(
                |_, _, _| {},
                |_, _, window, _| {
                    let hero = CAST[0];
                    for (x, dir) in [(48., 1.), (112., -1.)] {
                        let mut ink = paint::Ink {
                            window,
                            origin: point(px(x), px(48.)),
                            dir,
                            alpha: 1.,
                            light: false,
                        };
                        let pose = choreography::Pose {
                            x,
                            lift: 0.,
                            dir,
                            flight: 0.,
                            attack: 0.,
                            target: 0.,
                            jump: 0.,
                        };
                        sprite::body(&mut ink, hero, pose, 0.);
                    }
                },
            )
            .size_full()
        }
    }
    let (_, visual) = cx.add_window_view(|window, _| {
        window.set_scale_factor(1.5);
        Pair
    });
    visual.run_until_parked();
    visual.update(|window, _| {
        let quads = window.painted_quads();
        let mut expected = 0;
        let art = artwork::sprite_for(CAST[0].id);
        for (y, row) in art.run_a.iter().enumerate() {
            let mut start = 0;
            for run in row.as_bytes().chunk_by(|a, b| a == b) {
                let end = start + run.len();
                if let Some(color) = art.color(run[0]) {
                    for (x, i, j) in [(48., start, end), (112., 24 - end, 24 - start)] {
                        let edge = |v: f32| (v * window.scale_factor()).round();
                        let left = edge(x - 18. + 1.5 * i as f32);
                        let right = edge(x - 18. + 1.5 * j as f32);
                        let top = edge(12. + 1.5 * y as f32);
                        let bottom = edge(12. + 1.5 * (y + 1) as f32);
                        assert!(
                            quads.iter().any(|q| {
                                let b = q.bounds;
                                b.left().0 == left
                                    && b.right().0 == right
                                    && b.top().0 == top
                                    && b.bottom().0 == bottom
                                    && q.background.as_solid() == Some(gpui::rgb(color).into())
                            }),
                            "missing run at ({left},{top})..({right},{bottom})"
                        );
                        expected += 1;
                    }
                }
                start = end;
            }
        }
        assert_eq!(quads.len(), expected);
    });
}

#[test]
fn greetings_rotate_per_appearance_independently_of_the_starting_seed() {
    for hero in CAST {
        assert!(hero.quotes.iter().all(|q| !q.trim().is_empty()));
        assert_eq!(hero.quotes.into_iter().collect::<HashSet<_>>().len(), 3);
    }
    for (id, _) in choices() {
        let filter = Filter::parse(id);
        let mut patrol = Patrol::new(filter, 17, true, false);
        for visit in 0..4 {
            for _ in 0..filter.cycle_len() {
                let frame = patrol.step(0.5).unwrap();
                assert_eq!(frame.quote, frame.hero.quotes[visit % 3]);
                if frame.hero.id == "cyclops" && visit == 0 {
                    assert_eq!(frame.quote, "TO ME, MY X-MEN!");
                }
                assert!(patrol.step(choreography::END).is_none());
            }
        }
    }
    // Short non-snow runs exit early. Re-entering must still advance the line.
    let filter = Filter::parse("cyclops");
    let mut patrol = Patrol::new(filter, 11, true, false);
    for quote in ["TO ME, MY X-MEN!", "OPTIC BLAST!", "HOLD THE LINE!"] {
        patrol.configure(filter, true, false);
        assert_eq!(patrol.step(0.5).unwrap().quote, quote);
        patrol.configure(filter, false, false);
        assert!(patrol.step(0.5).is_none());
    }
}

#[test]
fn winter_patrols_return_to_the_tower_on_either_departure_side() {
    for hero in CAST {
        for seed in [0, 2] {
            for snow in [false, true] {
                let mut patrol = Patrol::new(Filter::parse(hero.id), seed, true, snow);
                let frame = patrol.step(0.1).unwrap();
                for width in [240., 299., 300., 301., 680., 1800., 2400.] {
                    let stage = Stage {
                        width,
                        left: 0.,
                        right: width,
                        height: 460.,
                        obstacle: None,
                    };
                    let home = if snow && width >= 300. {
                        66.
                    } else if seed == 2 {
                        width - 24.
                    } else {
                        24.
                    };
                    for t in [0., choreography::END] {
                        let pose = frame.pose(stage, t);
                        assert!((pose.x - home).abs() < 0.001, "{} at {width}", hero.id);
                        assert_eq!(pose.lift, 0.);
                    }
                    for i in 0..=276 {
                        let pose = frame.pose(stage, i as f32 / 30.);
                        assert!((0. ..=width).contains(&pose.x));
                        assert!((0. ..=stage.height).contains(&pose.lift));
                    }
                }
            }
        }
    }
}
