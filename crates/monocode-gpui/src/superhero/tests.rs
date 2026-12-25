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
            "all" => 14,
            "avengers-doomsday" => 8,
            "justice-league" => 6,
            _ => 1,
        };
        assert_eq!(filter.cycle_len(), count);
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
fn patrols_clear_obstacles_and_only_flyers_and_flash_cover_the_whole_pane() {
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
                    landed |= high >= obstacle.height && pose.lift < 1.;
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
                match hero.power {
                    Power::Shield | Power::Laser | Power::Tide => assert!(high <= 60.),
                    Power::Lasso => assert!((90. ..=93.).contains(&high)),
                    Power::Grapple => assert!(high > 200.),
                    _ => assert!(
                        high > 200. && left < stage.left + 36. && right > stage.right - 36.,
                        "{}",
                        hero.id
                    ),
                }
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
    for _ in 0..(CAST.len() * 280) {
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
                        for dt in [0.55, 2.1, 1.19, 1., 2.26] {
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
                            hook: None,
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

#[test]
fn thor_braces_stores_the_charge_then_dives_and_strikes_once() {
    use choreography::{LAND, LAUNCH};
    let sprite = artwork::sprite_for("thor");
    for width in [240., 300., 680., 1800., 2400.] {
        let stage = Stage {
            width,
            left: 0.,
            right: width,
            height: 480.,
            obstacle: None,
        };
        for (seed, snow) in [(0, true), (2, false)] {
            let mut patrol = Patrol::new(Filter::parse("thor"), seed, true, snow);
            let frame = patrol.step(1.05).unwrap();
            let at = |t| frame.pose(stage, t);
            let start = at(1.05);
            assert_eq!(thunder::charge(1.05), 0.);
            assert_eq!(thunder::charge(LAUNCH), 1.);
            for t in [1.55, 1.9, LAUNCH] {
                let pose = at(t);
                assert_eq!(pose.x, start.x);
                assert_eq!((pose.lift, pose.attack), (0., 0.));
                assert!(thunder::charge(t) > 0.2);
                assert_eq!(sprite::rows(sprite, Power::Thunder, pose, t), &sprite.fly);
            }
            let flight = |u| LAUNCH + u * (LAND - LAUNCH);
            assert!(at(flight(0.1)).lift > 300.);
            let impact = at(LAND);
            let mut height = stage.height;
            for i in 1..100 {
                let t = flight(i as f32 / 100.);
                let pose = at(t);
                assert_eq!(pose.attack, 0.);
                assert_eq!(thunder::charge(t), 1.);
                assert_eq!(sprite::rows(sprite, Power::Thunder, pose, t), &sprite.fly);
                if i >= 80 {
                    assert!((pose.x - impact.x).abs() < 0.001);
                    assert!(pose.lift < height);
                    height = pose.lift;
                }
            }
            assert_eq!((impact.lift, impact.attack), (0., 1.));
            assert_eq!(impact.target, impact.x);
            assert_eq!(at(LAND + 0.44).x, impact.x);
            assert!(at(LAND + 0.8).x != impact.x);
            assert_eq!(at(LAND + 0.8).target, impact.x);
            assert!(at(LAND + 0.1).attack > 0.95);
            assert!(at(LAND + 0.8).attack < 0.5);
            assert_eq!(at(LAND + 1.36).attack, 0.);
        }
    }
}

#[test]
fn thor_blast_clears_both_sides_and_only_during_the_impact_window() {
    use choreography::LAND;
    for width in [240., 300., 680., 1800., 2400.] {
        let stage = Stage {
            width,
            left: 0.,
            right: width,
            height: 480.,
            obstacle: None,
        };
        let mut patrol = Patrol::new(Filter::parse("thor"), 0, true, true);
        let mut sweeps = Vec::new();
        let mut center = None;
        for _ in 1..=225 {
            let frame = patrol.step(1. / 30.).unwrap();
            let pose = frame.pose(stage, frame.time);
            let mut pass = frame.sweeps(stage, pose);
            if (LAND..LAND + 0.55).contains(&frame.time) {
                let x = *center.get_or_insert(pose.x);
                for side in [-1., 1.] {
                    let sweep = pass.next().unwrap();
                    assert_eq!(sweep.from, x);
                    assert!((0. ..=width).contains(&sweep.to));
                    assert!((sweep.to - x) * side > 0.);
                    assert!(sweep.spray * side > 0.);
                    sweeps.push(sweep);
                }
                let duplicate = patrol.step(0.).unwrap();
                assert!(duplicate.sweeps(stage, pose).next().is_none());
            }
            assert!(pass.next().is_none());
        }
        crate::composer_snow::ComposerSnow::assert_radial_clearance(
            width,
            center.unwrap(),
            sweeps.into_iter(),
        );
    }
}

#[gpui::test]
fn thor_paints_charge_dive_and_slam_at_fractional_scale(cx: &mut gpui::TestAppContext) {
    use choreography::{LAND, LAUNCH};
    use gpui::{Context, Render, Window, canvas, point, prelude::*, px};
    struct Sequence;
    impl Render for Sequence {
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
                    for (i, t) in [1.9, LAUNCH, 3.7, LAND - 0.1, LAND, LAND + 0.3, LAND + 0.85]
                        .into_iter()
                        .enumerate()
                    {
                        let mut patrol = Patrol::new(Filter::parse("thor"), i, true, false);
                        let frame = patrol.step(t).unwrap();
                        let rim = point(px(240. * (i % 3) as f32), px(200. * (1 + i / 3) as f32));
                        paint(frame, stage, rim, None, window, cx);
                    }
                },
            )
            .size_full()
        }
    }
    for theme in ["light", "dark"] {
        crate::theme::configure(
            &crate::settings::Preferences {
                theme: theme.into(),
                ..Default::default()
            },
            false,
        );
        let (_, visual) = cx.add_window_view(|window, _| {
            window.set_scale_factor(1.5);
            Sequence
        });
        visual.run_until_parked();
        visual.update(|window, _| {
            let quads = window.painted_quads();
            let scale = window.scale_factor();
            // The charged flight frame has cyan eyes. At touchdown the steel
            // hammer's white rim must instead be at the base of the sprite.
            assert!(quads.iter().any(|q| q.background.as_solid()
                == Some(gpui::rgb(0x67e8f9).into())
                && q.bounds.left().0 < 240. * scale));
            assert!(quads.iter().any(|q| q.background.as_solid()
                == Some(gpui::rgb(paint::WHITE).into())
                && (q.bounds.top().0 - 394. * scale).abs() < 1.
                && (q.bounds.size.width.0 - 10. * scale).abs() < 1.));
        });
    }
}

#[test]
fn every_rival_has_two_complete_frames_and_the_right_opponents() {
    let pairs = [
        ("doctor-doom", "thanos"),
        ("thor", "thanos"),
        ("captain-america", "red-hulk"),
        ("human-torch", "doombot"),
        ("cyclops", "sentinel"),
        ("magneto", "sentinel"),
        ("iron-man", "ultron"),
        ("steve-rogers", "thanos"),
        ("superman", "darkseid"),
        ("batman", "joker"),
        ("the-flash", "reverse-flash"),
        ("wonder-woman", "ares"),
        ("green-lantern", "sinestro"),
        ("aquaman", "black-manta"),
    ];
    assert_eq!(pairs.len(), CAST.len());
    let rivals = CAST.iter().map(|h| h.villain).collect::<HashSet<_>>();
    assert_eq!(rivals.len(), 11);
    assert_eq!(artwork::VILLAINS.len(), rivals.len());
    for (id, rival) in pairs {
        let hero = Filter::parse(id).pick(0);
        assert_eq!((hero.id, hero.villain), (id, rival));
        let art = artwork::villain_for(rival);
        assert_eq!(art.id, rival);
        assert_ne!(art.idle, art.hit);
        let mut palette = HashSet::new();
        for &(key, color) in art.palette {
            assert!(key != b'.' && palette.insert(key) && color <= 0xffffff);
        }
        for rows in [&art.idle, &art.hit] {
            assert_eq!(rows.len(), 24);
            assert!(rows.iter().any(|row| row.bytes().any(|b| b != b'.')));
            for row in rows {
                assert_eq!(row.len(), 24);
                for key in row.bytes().filter(|&b| b != b'.') {
                    assert!(art.color(key).is_some(), "{rival} missing {key}");
                }
            }
        }
    }
    let all = Filter::parse("all");
    for i in 0..CAST.len() {
        let team = all.pick(i).team;
        assert!(all.pick(i + 1).team != team || all.pick(i + 2).team != team);
    }
}

#[test]
fn clashes_face_the_strike_recoil_inside_the_rim_and_leave_before_home() {
    use choreography::LAND;
    for hero in CAST {
        for (seed, snow) in [(0, false), (2, false), (0, true), (2, true)] {
            for width in [240., 299., 300., 301., 680., 1800., 2400.] {
                let stage = Stage {
                    width,
                    left: -40.,
                    right: width + 40.,
                    height: 400.,
                    obstacle: None,
                };
                let mut frame = Patrol::new(Filter::parse(hero.id), seed, true, snow)
                    .step(0.01)
                    .unwrap();
                let strike = LAND + hero.power.impact_delay();
                assert!(frame.clash(stage).is_none());
                let landing = frame.pose(stage, LAND);
                frame.time = strike;
                let contact = frame.clash(stage).unwrap();
                assert_eq!((contact.age, contact.alpha), (0., 1.));
                assert_eq!(contact.dir, -landing.dir);
                let pose = frame.pose(stage, strike);
                assert!(pose.attack > 0.99, "{}", hero.id);
                if hero.power == Power::Surge {
                    assert!((pose.x - contact.x).abs() < 0.001);
                } else {
                    assert!((pose.x - contact.x) * contact.dir > 34.);
                }
                for i in 0..=80 {
                    frame.time = LAND - 0.8 + i as f32 / 30.;
                    if let Some(foe) = frame.clash(stage) {
                        let min = if snow && width >= 300. { 112. } else { 20. };
                        assert!((min..=width - 20.).contains(&foe.x));
                        assert!((0. ..=1.).contains(&foe.alpha));
                        if foe.age > 0.3 {
                            assert!((foe.x - contact.x) * foe.dir < 0.);
                        }
                    }
                }
                frame.time = strike + 0.7;
                assert!(frame.clash(stage).is_none());
            }
        }
    }
}

#[gpui::test]
fn duels_paint_idle_counter_and_recoil_in_both_themes(cx: &mut gpui::TestAppContext) {
    use choreography::LAND;
    use gpui::{Context, Render, Window, canvas, point, prelude::*, px};
    struct Duel(Hero);
    impl Render for Duel {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let hero = self.0;
            canvas(
                |_, _, _| {},
                move |_, _, window, cx| {
                    let stage = Stage {
                        width: 240.,
                        left: 0.,
                        right: 240.,
                        height: 160.,
                        obstacle: None,
                    };
                    let impact = LAND + hero.power.impact_delay();
                    for (i, t) in [LAND - 0.18, impact - 0.10, impact + 0.12]
                        .into_iter()
                        .enumerate()
                    {
                        let mut patrol = Patrol::new(Filter::parse(hero.id), 0, true, false);
                        let frame = patrol.step(t).unwrap();
                        let rim = point(px(240. * i as f32), px(170.));
                        paint(frame, stage, rim, None, window, cx);
                    }
                },
            )
            .size_full()
        }
    }
    for theme in ["light", "dark"] {
        crate::theme::configure(
            &crate::settings::Preferences {
                theme: theme.into(),
                ..Default::default()
            },
            false,
        );
        for hero in CAST {
            let (_, visual) = cx.add_window_view(|w, _| {
                w.set_scale_factor(1.5);
                Duel(hero)
            });
            visual.run_until_parked();
            visual.update(|w, _| {
                let quads = w.painted_quads();
                let scale = w.scale_factor();
                let ink = artwork::villain_for(hero.villain).color(b'K').unwrap();
                for i in 0..3 {
                    let panel = (240. * i as f32 * scale)..(240. * (i + 1) as f32 * scale);
                    assert!(
                        quads.iter().any(|q| panel.contains(&q.bounds.left().0)
                            && q.background.as_solid() == Some(gpui::rgb(ink).into())),
                        "{} panel {i}",
                        hero.id
                    );
                }
                if matches!(hero.power, Power::Heat | Power::Prism) {
                    // Gold collision halo only appears where the beams meet.
                    assert!(quads.iter().any(|q| {
                        (240. * scale..480. * scale).contains(&q.bounds.left().0)
                            && q.background.as_solid().is_some_and(|color| {
                                color.h == gpui::Hsla::from(gpui::rgb(0xffbd37)).h
                            })
                    }));
                }
            });
        }
    }
}

#[test]
fn projectiles_and_opposing_beams_clear_snow_only_on_contact() {
    let stage = Stage {
        width: 680.,
        left: 0.,
        right: 680.,
        height: 360.,
        obstacle: None,
    };
    for id in [
        "steve-rogers",
        "iron-man",
        "superman",
        "green-lantern",
        "batman",
    ] {
        let mut patrol = Patrol::new(Filter::parse(id), 0, true, true);
        let mut frame = patrol.step(choreography::LAND).unwrap();
        let impact = choreography::LAND + frame.hero.power.impact_delay();
        frame.time = impact - 0.06;
        let before = frame.pose(stage, frame.time);
        assert!(before.attack > 0.);
        assert!(frame.sweeps(stage, before).next().is_none());
        frame.time = impact;
        let hit = frame.pose(stage, frame.time);
        let sweep = frame.sweeps(stage, hit).next().unwrap();
        assert_eq!(sweep.to, frame.clash(stage).unwrap().x);
        if id == "steve-rogers" {
            assert_eq!(frame.pose(stage, impact + 0.44).attack, 0.);
        }
    }
}

fn outbound_time(u: f32) -> f32 {
    choreography::LAUNCH + u * (choreography::LAND - choreography::LAUNCH)
}

fn traversal_stage(width: f32) -> Stage {
    Stage {
        width,
        left: -120.,
        right: width + 120.,
        height: 480.,
        obstacle: None,
    }
}

#[test]
fn eight_flyers_bank_in_the_pane_while_flash_runs_the_edges() {
    let flyers = [
        "superman",
        "iron-man",
        "thor",
        "doctor-doom",
        "magneto",
        "human-torch",
        "captain-america",
        "green-lantern",
    ];
    for width in [240., 300., 680., 1800., 2400.] {
        let stage = traversal_stage(width);
        let ceiling = stage.height - 54.;
        for id in flyers.into_iter().chain(["the-flash"]) {
            for seed in [0, 2] {
                let frame = Patrol::new(Filter::parse(id), seed, true, false)
                    .step(0.)
                    .unwrap();
                let (mut left, mut right, mut high) = (width, 0_f32, 0_f32);
                for i in 0..=400 {
                    let pose = frame.pose(stage, outbound_time(i as f32 / 400.));
                    left = left.min(pose.x);
                    right = right.max(pose.x);
                    high = high.max(pose.lift);
                    if id == "the-flash" {
                        assert_eq!(pose.flight, 0.);
                        if pose.lift > 0.01 && pose.lift < ceiling - 0.01 {
                            assert!(pose.x <= stage.left + 32.1 || pose.x >= stage.right - 32.1);
                        }
                    } else if i == 200 {
                        assert_eq!(pose.flight, 1., "{id}");
                    }
                }
                assert!(
                    left < stage.left + 33. && right > stage.right - 33. && high > 200.,
                    "{id}"
                );
            }
        }
    }
}

#[test]
fn rim_patrols_land_between_leaps_and_never_use_flight() {
    for width in [240., 300., 680., 1800., 2400.] {
        let stage = traversal_stage(width);
        for (id, peak, leaps) in [
            ("steve-rogers", 38., 2),
            ("cyclops", 42., 1),
            ("aquaman", 28., 0),
            ("wonder-woman", 92., 2),
        ] {
            let sprite = artwork::sprite_for(id);
            for (seed, snow) in [(0, false), (2, false), (2, true)] {
                let frame = Patrol::new(Filter::parse(id), seed, true, snow)
                    .step(0.)
                    .unwrap();
                let at = |u| frame.pose(stage, outbound_time(u));
                let landing = at(1.);
                let home = frame.pose(stage, 0.).x;
                let (mut count, mut peak_seen, mut previous) = (0, 0_f32, at(0.));
                for i in 1..=400 {
                    let u = i as f32 / 400.;
                    let pose = at(u);
                    assert_eq!(pose.flight, 0.);
                    assert!(
                        (home.min(landing.x) - 0.001..=home.max(landing.x) + 0.001)
                            .contains(&pose.x)
                    );
                    assert!((pose.x - previous.x) * landing.dir <= 0.001);
                    assert!((0. ..=peak + 0.001).contains(&pose.lift), "{id} at {u}");
                    peak_seen = peak_seen.max(pose.lift);
                    count += usize::from(pose.jump > 0.1 && previous.jump <= 0.1);
                    let rows = sprite::rows(sprite, frame.hero.power, pose, outbound_time(u));
                    if pose.lift > 1. {
                        assert_eq!(rows, &sprite.fly);
                    } else if pose.lift == 0. {
                        assert_ne!(rows, &sprite.fly);
                    }
                    if id == "aquaman" {
                        assert_eq!(pose.jump, 0.);
                        if (0.12..=0.88).contains(&u) {
                            assert!(pose.lift >= 9.99);
                        }
                    } else {
                        assert_eq!(pose.jump, pose.lift);
                    }
                    if pose.attack > 0. {
                        assert_eq!(id, "cyclops");
                        assert!((0.379..=0.541).contains(&u));
                        assert!((pose.target - pose.x) * landing.dir > 0.);
                        assert_eq!(pose.dir, landing.dir);
                    }
                    previous = pose;
                }
                assert_eq!(count, leaps, "{id}");
                assert!((peak_seen - peak).abs() < 0.01);
                assert_eq!(landing.lift, 0.);
                if leaps == 2 {
                    assert_eq!(at(0.5).lift, 0.);
                }
                if id == "cyclops" {
                    assert!(at(0.45).attack > 0.95);
                    assert_eq!(at(0.6).attack, 0.);
                }
            }
        }
    }
}

#[test]
fn batman_reels_swings_on_a_fixed_cable_and_only_descends_after_release() {
    use traversal::{HAND, HOOK_INSET};
    for width in [240., 300., 680., 1800., 2400.] {
        for height in [50., 160., 480., 900.] {
            for obstacle in [
                None,
                Some(Obstacle {
                    left: width * 0.5 - 18.,
                    right: width * 0.5 + 18.,
                    height: 64.,
                }),
            ] {
                let stage = Stage {
                    height,
                    obstacle,
                    ..traversal_stage(width)
                };
                for seed in [0, 2] {
                    let frame = Patrol::new(Filter::parse("batman"), seed, true, false)
                        .step(0.)
                        .unwrap();
                    let at = |u| frame.pose(stage, outbound_time(u));
                    let start = at(0.);
                    let hook = start.hook.unwrap();
                    assert!((hook - start.x - start.dir * HAND.0).abs() < 0.001);
                    let mut previous = start;
                    let mut length = None;
                    for i in 1..=400 {
                        let u = i as f32 / 400.;
                        let pose = at(u);
                        assert_eq!(pose.flight, 0.);
                        if u < 0.6 {
                            assert_eq!(pose.hook, Some(hook));
                            if u < 0.16 {
                                assert_eq!(pose.x, start.x);
                            } else {
                                let dx = hook - (pose.x + HAND.0 * pose.dir);
                                let dy = height - HOOK_INSET + HAND.1 - pose.lift;
                                let radius = dx.hypot(dy);
                                assert!((radius - *length.get_or_insert(radius)).abs() < 0.001);
                            }
                        } else {
                            assert!(pose.hook.is_none());
                            if previous.hook.is_some() {
                                assert!(
                                    (pose.lift - previous.lift).abs() < 0.5,
                                    "discontinuity at release {u} on {width}x{height}"
                                );
                            } else {
                                assert!(
                                    pose.lift <= previous.lift + 0.001,
                                    "unexpected climb at {u} on {width}x{height}"
                                );
                            }
                        }
                        previous = pose;
                    }
                    assert_eq!(previous.lift, 0.);
                    assert!(previous.hook.is_none());
                }
            }
        }
    }
}

#[test]
fn double_leaps_find_footing_beyond_a_tall_jump_button() {
    for id in ["steve-rogers", "wonder-woman"] {
        for width in [240., 300., 680., 1800., 2400.] {
            let button = Obstacle {
                left: width * 0.5 - 18.,
                right: width * 0.5 + 18.,
                height: 70.,
            };
            let stage = Stage {
                obstacle: Some(button),
                ..traversal_stage(width)
            };
            for (seed, snow) in [(0, false), (2, false), (2, true)] {
                let frame = Patrol::new(Filter::parse(id), seed, true, snow)
                    .step(0.)
                    .unwrap();
                let mut crossed = false;
                for i in 0..=400 {
                    let pose = frame.pose(stage, outbound_time(i as f32 / 400.));
                    if (button.left..=button.right).contains(&pose.x) {
                        assert!(pose.lift >= button.height);
                        crossed = true;
                    }
                    if i == 200 {
                        assert!(pose.lift < 1.);
                    }
                }
                assert!(crossed);
            }
        }
    }
}
