// The pickers that open as flyouts beside a menu row: ModelPicker.tsx's
// ModelFlyout and SearchableProjectPicker.tsx's ProjectPickerPopover. Each
// owns a search field; arrows and Enter in it move and pick in the list.
use crate::{input, theme::*, workspace::project_name};
use gpui::{
    AnyElement, Context, Entity, EventEmitter, FocusHandle, Focusable, KeyDownEvent, Role,
    ScrollHandle, SharedString, Subscription, Window, div, prelude::*, px,
};
use monocode_core::catalog::{self, Model};
use monocode_core::provider::{self, Kind};

mod model_source;
pub(crate) use model_source::{model_source, source_label};

/// Friendly names used before a provider's live catalog arrives.
pub(crate) const CLAUDE_MODELS: &[(&str, &str)] = &[
    ("claude-sonnet-5", "Claude Sonnet 5"),
    ("claude-opus-5", "Claude Opus 5"),
    ("claude-opus-5-5", "Claude Opus 5.5"),
    ("claude-fable-5", "Claude Fable 5"),
    ("claude-opus-4-6", "Opus 4.6"),
    ("claude-sonnet-4-6", "Sonnet 4.6"),
    ("claude-haiku-4-5", "Haiku 4.5"),
    ("claude-opus-4-5", "Opus 4.5"),
];

/// The display name for a model id; `None` is the provider's default.
pub(crate) fn model_name(kind: Kind, model: Option<&str>) -> SharedString {
    if model.is_some_and(contains_account_id) {
        return kind.label().into();
    }
    // A remote host prefixes its IDs with the provider: `claude:opus`.
    let native = model
        .filter(|id| id.starts_with(&format!("{}:", kind.id())))
        .map(|id| monocode_core::store::native_model(id, kind.id()));
    match native.as_ref().map_or(model, |id| id.as_deref()) {
        None => kind.label().into(),
        Some("sonnet") => "Sonnet".into(),
        Some("opus") => "Opus".into(),
        Some("haiku") => "Haiku".into(),
        Some(id) => CLAUDE_MODELS
            .iter()
            .find(|(model, _)| *model == id)
            .map_or_else(
                || {
                    if let Some(name) = id.strip_prefix("gpt-") {
                        let parts = name
                            .split('-')
                            .map(|part| match part {
                                "codex" => "Codex".into(),
                                "sol" => "Sol".into(),
                                "astra" => "Astra".into(),
                                "mini" => "Mini".into(),
                                "max" => "Max".into(),
                                other => other.to_owned(),
                            })
                            .collect::<Vec<String>>()
                            .join("-");
                        format!("GPT-{parts}").into()
                    } else {
                        id.to_owned().into()
                    }
                },
                |(_, name)| (*name).into(),
            ),
    }
}

/// Account metadata is never a model label, including stale fixture responses.
pub(crate) fn model_display_name(kind: Kind, id: &str, name: &str) -> SharedString {
    if name.trim().is_empty() || contains_account_id(name) {
        model_name(kind, Some(id))
    } else {
        name.to_owned().into()
    }
}
/// A model's name from a cached catalog, else its friendly fallback.
pub(crate) fn cached_model_name(kind: Kind, id: Option<&str>) -> SharedString {
    id.and_then(|id| catalog::cached_name(kind, id).map(|name| model_display_name(kind, id, &name)))
        .unwrap_or_else(|| model_name(kind, id))
}
/// Saved favorites and recents hold whatever ID the pick used, and a remote host
/// spells a model differently: `sonnet` here is `claude:sonnet` there.
fn same_model(kind: Kind, a: &str, b: &str) -> bool {
    use monocode_core::store::native_model;
    a == b || native_model(a, kind.id()).is_some_and(|a| Some(a) == native_model(b, kind.id()))
}
/// Whether a local catalog still offers a saved model ID, by its own ID or
/// the concrete model behind one of its aliases.
fn listed(models: &[Model], id: &str) -> bool {
    models
        .iter()
        .any(|model| model.id == id || model.alias_target.as_deref() == Some(id))
}
/// The row of a host's catalog that a saved model ID means, if it has one.
pub(crate) fn hosted_model<'a>(models: &'a [Model], kind: Kind, id: &str) -> Option<&'a Model> {
    models
        .iter()
        .find(|model| model.id == id)
        .or_else(|| models.iter().find(|model| same_model(kind, &model.id, id)))
}
/// saveRecentModelChoice: the pick moves to the front of the six recents.
pub(crate) fn remember_model(kind: Kind, model: Option<String>, cx: &mut gpui::App) {
    if cx.has_global::<crate::settings::Preferences>() {
        cx.update_global::<crate::settings::Preferences, _>(|prefs, _| {
            let choice = crate::settings::ModelChoice {
                provider: kind.id().into(),
                model,
            };
            prefs.recent_models.retain(|old| old != &choice);
            prefs.recent_models.insert(0, choice);
            prefs.recent_models.truncate(6);
        });
    }
}
/// The accessible name of a row's favorite star.
fn favorite_label(starred: bool, name: &str) -> String {
    if starred {
        format!("Remove {name} from favorites")
    } else {
        format!("Add {name} to favorites")
    }
}
fn contains_account_id(value: &str) -> bool {
    value.match_indices("account-").any(|(offset, _)| {
        let tail = &value[offset + "account-".len()..];
        let end = tail
            .find(|c: char| !c.is_ascii_hexdigit() && c != '-')
            .unwrap_or(tail.len());
        let token = tail[..end].trim_end_matches('-');
        let canonical = token.len() == 36
            && token.bytes().enumerate().all(|(i, b)| {
                if [8, 13, 18, 23].contains(&i) {
                    b == b'-'
                } else {
                    b.is_ascii_hexdigit()
                }
            });
        (token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit())) || canonical
    })
}

#[cfg(test)]
mod model_label_tests {
    use super::*;

    #[gpui::test]
    fn remote_model_availability_comes_from_the_host(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| {
            let list = cx.new(|cx| {
                ModelList::new_for(
                    Kind::Codex,
                    None,
                    "remote://env/home/code",
                    Default::default(),
                    cx,
                )
                .hide_providers(vec!["claude".into()])
            });
            list.update(cx, |list, cx| {
                list.remote_providers = Some(vec![Kind::Claude]);
                list.missing = vec![Kind::Codex];
                list.tab = ModelTab::Harness(Kind::Claude);
                assert!(list.hidden.is_empty());
                assert!(list.enabled(Kind::Claude));
                assert!(!list.enabled(Kind::Codex));
                assert!(!list.enabled(Kind::Cursor));
                // Until its host catalog arrives, no local Claude aliases
                // are advertised as available remote models.
                let entries = list.entries(cx);
                assert_eq!(entries.len(), 1);
                assert_eq!(entries[0].id, None);
            });
        });
    }

    fn hosted(id: &str, name: &str) -> Model {
        Model {
            id: id.into(),
            name: name.into(),
            alias_target: None,
            efforts: Vec::new(),
            default_effort: None,
            fast: false,
            thinking: false,
            default: false,
            tiers: Vec::new(),
            controls: Vec::new(),
        }
    }
    fn hosted_claude() -> catalog::RemoteCatalog {
        catalog::RemoteCatalog {
            providers: vec![Kind::Claude, Kind::Codex],
            models: [
                (
                    Kind::Claude,
                    vec![
                        hosted("claude:opus", "Opus 5.5"),
                        hosted("claude:sonnet", "Sonnet 5.5"),
                        hosted("claude:haiku-4-5-20251001", "Haiku 4.5"),
                    ],
                ),
                (Kind::Codex, vec![hosted("codex:gpt-test", "GPT Test")]),
            ]
            .into_iter()
            .collect(),
            errors: Default::default(),
        }
    }
    /// What the local side leaves behind: bare CLI aliases, one model the host
    /// doesn't offer, and the host's own ID from an earlier remote pick.
    fn saved_locally() -> crate::settings::Preferences {
        let choice = |model: &str| crate::settings::ModelChoice {
            provider: "claude".into(),
            model: Some(model.into()),
        };
        crate::settings::Preferences {
            recent_models: vec![
                choice("claude:opus"),
                choice("sonnet"),
                choice("opus"),
                choice("claude-haiku-4-5-20251001"),
                choice("local-only"),
            ],
            favorite_models: vec![choice("sonnet"), choice("local-only")],
            ..Default::default()
        }
    }
    fn rows(list: &Entity<ModelList>, cx: &gpui::App) -> Vec<(Option<String>, String, bool)> {
        list.read(cx)
            .entries(cx)
            .into_iter()
            .map(|entry| (entry.id, entry.name.to_string(), entry.enabled))
            .collect()
    }
    fn row(id: Option<&str>, name: &str, enabled: bool) -> (Option<String>, String, bool) {
        (id.map(str::to_owned), name.to_owned(), enabled)
    }

    #[test]
    fn a_hosts_prefixed_id_gets_the_same_name_as_the_bare_one() {
        for (id, name) in [
            ("claude:opus", "Opus"),
            ("claude:opus-5-5", "Claude Opus 5.5"),
            ("opus", "Opus"),
        ] {
            assert_eq!(model_name(Kind::Claude, Some(id)).as_ref(), name);
        }
        assert_eq!(
            model_name(Kind::Codex, Some("codex:gpt-6.1-sol")).as_ref(),
            "GPT-6.1-Sol"
        );
    }

    #[test]
    fn saved_ids_find_the_hosts_spelling_of_a_model() {
        let catalog = hosted_claude();
        let claude = &catalog.models[&Kind::Claude];
        let found = |id| hosted_model(claude, Kind::Claude, id).map(|m| m.id.as_str());
        assert_eq!(found("opus"), Some("claude:opus"));
        assert_eq!(found("claude:opus"), Some("claude:opus"));
        assert_eq!(found("opus[1m]"), Some("claude:opus"));
        assert_eq!(
            found("claude-haiku-4-5-20251001"),
            Some("claude:haiku-4-5-20251001")
        );
        assert_eq!(found("haiku"), None);
        assert_eq!(found("local-only"), None);
    }

    #[gpui::test]
    fn a_remote_picker_lists_nothing_local_before_its_first_catalog(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| {
            cx.set_global(saved_locally());
            let list = cx.new(|cx| {
                ModelList::new_for(
                    Kind::Claude,
                    Some("claude:opus".into()),
                    "remote://env/no-catalog-yet",
                    Default::default(),
                    cx,
                )
            });
            assert_eq!(
                rows(&list, cx),
                [
                    row(None, "Default", false),
                    row(Some("claude:opus"), "Opus", false),
                ]
            );
            assert_eq!(list.read(cx).current_index(cx), 1);
        });
    }

    #[gpui::test]
    fn a_remote_picker_opens_ready_from_its_last_catalog(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| {
            cx.set_global(saved_locally());
            let project = "remote://env/cached-catalog";
            catalog::remember_remote_catalog(project, &hosted_claude());
            let list = cx.new(|cx| {
                ModelList::new_for(
                    Kind::Claude,
                    Some("opus".into()),
                    project,
                    Default::default(),
                    cx,
                )
            });
            // Recents become the host's rows, once each, and the rest follow.
            assert_eq!(
                rows(&list, cx),
                [
                    row(None, "Default", true),
                    row(Some("claude:opus"), "Opus 5.5", true),
                    row(Some("claude:sonnet"), "Sonnet 5.5", true),
                    row(Some("claude:haiku-4-5-20251001"), "Haiku 4.5", true),
                ]
            );
            // A session saved with the bare alias still marks the host's row.
            assert_eq!(list.read(cx).current_index(cx), 1);
            assert!(
                list.read(cx)
                    .remote_providers
                    .as_ref()
                    .is_some_and(|providers| providers.contains(&Kind::Codex))
            );
            list.update(cx, |list, _| list.tab = ModelTab::Favorites);
            assert_eq!(
                rows(&list, cx),
                [row(Some("claude:sonnet"), "Claude Code · Sonnet 5.5", true)]
            );
        });
    }

    #[gpui::test]
    fn a_star_on_a_hosts_row_follows_the_favorite_saved_locally(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| {
            cx.set_global(saved_locally());
            let project = "remote://env/cached-favorites";
            catalog::remember_remote_catalog(project, &hosted_claude());
            let list = cx
                .new(|cx| ModelList::new_for(Kind::Claude, None, project, Default::default(), cx));
            let starred =
                |id: &str, cx: &gpui::App| list.read(cx).favorite(Kind::Claude, Some(id), cx);
            assert!(starred("claude:sonnet", cx));
            assert!(!starred("claude:opus", cx));
            list.update(cx, |list, cx| {
                list.toggle_favorite(Kind::Claude, Some("claude:sonnet".into()), cx)
            });
            assert!(!starred("claude:sonnet", cx));
            assert_eq!(
                favorites(cx),
                [("claude".to_owned(), Some("local-only".to_owned()))]
            );
        });
    }

    #[gpui::test]
    fn a_local_picker_keeps_saved_ids_as_they_are(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| {
            cx.set_global(saved_locally());
            let list = cx
                .new(|cx| ModelList::new_for(Kind::Claude, None, "/work", Default::default(), cx));
            list.update(cx, |list, _| list.tab = ModelTab::Harness(Kind::Claude));
            let ids: Vec<_> = rows(&list, cx).into_iter().map(|row| row.0).collect();
            assert!(ids.contains(&Some("sonnet".to_owned())));
            assert!(ids.contains(&Some("local-only".to_owned())));
            assert!(list.read(cx).favorite(Kind::Claude, Some("sonnet"), cx));
            assert!(
                !list
                    .read(cx)
                    .favorite(Kind::Claude, Some("claude:sonnet"), cx)
            );
        });
    }

    fn choice(provider: &str, model: &str) -> crate::settings::ModelChoice {
        crate::settings::ModelChoice {
            provider: provider.into(),
            model: Some(model.into()),
        }
    }

    #[gpui::test]
    fn a_recent_the_catalog_stopped_listing_is_hidden_then_forgotten(
        cx: &mut gpui::TestAppContext,
    ) {
        cx.update(|cx| {
            cx.set_global(crate::settings::Preferences {
                recent_models: vec![
                    choice("pi", "explabs/gone"),
                    choice("pi", "explabs/kept"),
                    choice("claude", "opus"),
                ],
                ..Default::default()
            })
        });
        let (window, _picks, _events) =
            rendered_picker(cx, Kind::Pi, "/work", &["explabs/kept", "explabs/new"]);
        window
            .update(cx, |list, _, cx| {
                list.tab = ModelTab::Harness(Kind::Pi);
                let ids: Vec<_> = list.entries(cx).into_iter().map(|e| e.id).collect();
                assert_eq!(
                    ids,
                    [
                        None,
                        Some("explabs/kept".into()),
                        Some("explabs/new".into())
                    ]
                );
                list.forget_unlisted_recents(Kind::Pi, cx);
            })
            .unwrap();
        cx.update(|cx| {
            let recents = &cx.global::<crate::settings::Preferences>().recent_models;
            // Other providers' recents are not this catalog's to judge.
            assert_eq!(
                *recents,
                [choice("pi", "explabs/kept"), choice("claude", "opus")]
            );
        });
    }

    #[gpui::test]
    fn a_recent_named_by_an_aliass_concrete_model_stays(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| {
            cx.set_global(crate::settings::Preferences {
                recent_models: vec![choice("claude", "claude-opus-5-5")],
                ..Default::default()
            })
        });
        let (window, _picks, _events) = rendered_picker(cx, Kind::Claude, "/work", &["opus"]);
        window
            .update(cx, |list, _, cx| {
                list.catalogs[0].1[0].alias_target = Some("claude-opus-5-5".into());
                list.forget_unlisted_recents(Kind::Claude, cx);
            })
            .unwrap();
        cx.update(|cx| {
            assert_eq!(
                cx.global::<crate::settings::Preferences>().recent_models,
                [choice("claude", "claude-opus-5-5")]
            )
        });
    }

    #[gpui::test]
    fn the_rail_refreshes_the_open_provider_or_every_favorites(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| {
            cx.set_global(crate::settings::Preferences {
                favorite_models: vec![
                    choice("codex", "gpt-saved"),
                    choice("claude", "opus"),
                    choice("codex", "gpt-other"),
                ],
                ..Default::default()
            })
        });
        let (window, picks, _events) = rendered_picker(cx, Kind::Pi, "/work", &["explabs/kept"]);
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.refresh().unwrap();
        let button = visual
            .debug_bounds("refresh-models")
            .expect("the rail ends in a refresh button");
        visual.simulate_click(button.center(), Default::default());
        assert!(picks.borrow().is_empty(), "refreshing never picks a model");
        window
            .update(visual, |list, _, cx| {
                list.tab = ModelTab::Harness(Kind::Pi);
                assert_eq!(list.refresh_targets(cx), [Kind::Pi]);
                list.tab = ModelTab::Favorites;
                assert_eq!(list.refresh_targets(cx), [Kind::Claude, Kind::Codex]);
            })
            .unwrap();
    }

    #[test]
    fn account_metadata_never_becomes_a_model_label() {
        for id in [
            "account-de37caea9106642f26b59835a2e9aa4f",
            "fixture-account-de37caea-9106-642f-26b5-9835a2e9aa4f",
        ] {
            let label = format!("{id} model");
            assert_eq!(model_name(Kind::Codex, Some(id)).as_ref(), "Codex");
            assert_eq!(
                model_display_name(Kind::Codex, id, &label).as_ref(),
                "Codex"
            );
            assert_eq!(
                model_display_name(Kind::Codex, "gpt-6.1-sol", &label).as_ref(),
                "GPT-6.1-Sol"
            );
        }
        assert_eq!(
            model_display_name(Kind::Codex, "custom-model", "My custom model").as_ref(),
            "My custom model"
        );
        assert_eq!(
            model_name(Kind::Codex, Some("custom-model")).as_ref(),
            "custom-model"
        );
    }

    #[gpui::test]
    fn remembered_favorites_and_recents_keep_provider_identity_and_busy_rules(
        cx: &mut gpui::TestAppContext,
    ) {
        cx.update(|cx| {
            let prefs = crate::settings::Preferences {
                model_picker_tab: Some("favorites".into()),
                favorite_models: vec![
                    crate::settings::ModelChoice {
                        provider: "codex".into(),
                        model: Some("gpt-saved".into()),
                    },
                    crate::settings::ModelChoice {
                        provider: "claude".into(),
                        model: Some("opus".into()),
                    },
                ],
                recent_models: vec![crate::settings::ModelChoice {
                    provider: "codex".into(),
                    model: Some("gpt-recent".into()),
                }],
                ..Default::default()
            };
            cx.set_global(prefs);
            let list = cx.new(|cx| {
                ModelList::new_for(
                    Kind::Codex,
                    Some("gpt-saved".into()),
                    "/work",
                    Default::default(),
                    cx,
                )
                .allow_provider_switch(false)
            });
            let favorites = list.read(cx).entries(cx);
            assert_eq!(favorites.len(), 2);
            assert_eq!(favorites[0].kind, Kind::Codex);
            assert!(favorites[0].enabled);
            assert_eq!(favorites[1].kind, Kind::Claude);
            assert!(!favorites[1].enabled);
            list.update(cx, |list, _| list.tab = ModelTab::Harness(Kind::Codex));
            let rows = list.read(cx).entries(cx);
            assert_eq!(rows[1].id.as_deref(), Some("gpt-recent"));
            assert_eq!(rows[2].id.as_deref(), Some("gpt-saved"));
            assert_eq!(list.read(cx).current_index(cx), 2);
        });
    }

    type Picks = std::rc::Rc<std::cell::RefCell<Vec<(&'static str, Option<String>)>>>;

    /// A rendered picker over `project`, with `models` as `kind`'s live catalog.
    fn rendered_picker(
        cx: &mut gpui::TestAppContext,
        kind: Kind,
        project: &str,
        models: &[&str],
    ) -> (gpui::WindowHandle<ModelList>, Picks, Subscription) {
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|cx| ModelList::new_for(kind, None, project, Default::default(), cx))
            })
            .unwrap()
        });
        let picks = Picks::default();
        let output = picks.clone();
        let events = window
            .update(cx, |list, _, cx| {
                list.catalogs = vec![(
                    kind,
                    models
                        .iter()
                        .map(|id| Model {
                            id: (*id).into(),
                            name: (*id).into(),
                            alias_target: None,
                            efforts: Vec::new(),
                            default_effort: None,
                            fast: false,
                            thinking: false,
                            default: false,
                            tiers: Vec::new(),
                            controls: Vec::new(),
                        })
                        .collect(),
                )];
                list.remote_providers = list.remote_project.is_some().then(|| vec![kind]);
                cx.notify();
                cx.subscribe(&cx.entity(), move |_, _, picked: &ModelPicked, _| {
                    output.borrow_mut().push((picked.0.id(), picked.1.clone()))
                })
            })
            .unwrap();
        (window, picks, events)
    }
    /// Debug selectors are `'static`; leaking a few test strings is fine.
    fn star(ix: usize) -> &'static str {
        Box::leak(format!("model-star-{ix}").into_boxed_str())
    }
    fn click_star(visual: &mut gpui::VisualTestContext, ix: usize) {
        visual.refresh().unwrap();
        let bounds = visual
            .debug_bounds(star(ix))
            .unwrap_or_else(|| panic!("{} is rendered", star(ix)));
        visual.simulate_click(bounds.center(), Default::default());
        visual.refresh().unwrap();
    }
    fn favorites(cx: &gpui::App) -> Vec<(String, Option<String>)> {
        cx.global::<crate::settings::Preferences>()
            .favorite_models
            .iter()
            .map(|choice| (choice.provider.clone(), choice.model.clone()))
            .collect()
    }

    #[test]
    fn favorite_star_names_say_what_the_click_does() {
        assert_eq!(favorite_label(false, "Fast"), "Add Fast to favorites");
        assert_eq!(favorite_label(true, "Fast"), "Remove Fast from favorites");
    }

    #[gpui::test]
    fn star_toggles_a_favorite_without_picking_the_row(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| cx.set_global(crate::settings::Preferences::default()));
        let (window, picks, _events) =
            rendered_picker(cx, Kind::Codex, "/work", &["example-model"]);
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        // Default (0) and the catalog's model (1) both get a star.
        visual.refresh().unwrap();
        assert!(visual.debug_bounds("model-star-0").is_some());
        click_star(visual, 1);
        visual.update(|_, cx| {
            assert_eq!(
                favorites(cx),
                vec![("codex".into(), Some("example-model".into()))]
            )
        });
        assert!(picks.borrow().is_empty(), "the star never picks the row");
        window
            .update(visual, |list, _, cx| {
                assert_eq!(list.current, None);
                assert!(list.favorite(Kind::Codex, Some("example-model"), cx));
                assert!(
                    !cx.global::<crate::settings::Preferences>()
                        .recent_models
                        .iter()
                        .any(|c| c.model.is_some())
                );
                // The Favorites tab now lists it.
                list.tab = ModelTab::Favorites;
                let entries = list.entries(cx);
                assert_eq!(entries.len(), 1);
                assert_eq!(entries[0].id.as_deref(), Some("example-model"));
                assert_eq!(entries[0].kind, Kind::Codex);
                cx.notify();
            })
            .unwrap();
        // Un-starring from the Favorites tab removes it again.
        click_star(visual, 0);
        visual.update(|_, cx| assert!(favorites(cx).is_empty()));
        assert!(picks.borrow().is_empty());
        window
            .update(visual, |list, _, cx| assert!(list.entries(cx).is_empty()))
            .unwrap();
    }

    #[gpui::test]
    fn picking_the_option_still_picks_and_leaves_favorites_alone(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| cx.set_global(crate::settings::Preferences::default()));
        let (window, picks, _events) =
            rendered_picker(cx, Kind::Codex, "/work", &["example-model"]);
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.refresh().unwrap();
        // The option sits left of its star, so aim at the row's left edge.
        let star = visual.debug_bounds("model-star-1").unwrap();
        visual.simulate_click(
            gpui::point(star.left() - gpui::px(80.), star.center().y),
            Default::default(),
        );
        assert_eq!(
            *picks.borrow(),
            vec![("codex", Some("example-model".to_owned()))]
        );
        visual.update(|_, cx| assert!(favorites(cx).is_empty()));
    }

    #[gpui::test]
    fn every_favorite_row_has_a_star(cx: &mut gpui::TestAppContext) {
        let prefs = crate::settings::Preferences {
            favorite_models: vec![
                crate::settings::ModelChoice {
                    provider: "codex".into(),
                    model: Some("example-model".into()),
                },
                crate::settings::ModelChoice {
                    provider: "claude".into(),
                    model: None,
                },
            ],
            ..Default::default()
        };
        cx.update(|cx| cx.set_global(prefs));
        let (window, _picks, _events) = rendered_picker(cx, Kind::Codex, "/work", &[]);
        window
            .update(cx, |list, _, cx| {
                list.tab = ModelTab::Favorites;
                assert_eq!(list.entries(cx).len(), 2);
                cx.notify();
            })
            .unwrap();
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.refresh().unwrap();
        assert!(visual.debug_bounds(star(0)).is_some());
        assert!(visual.debug_bounds(star(1)).is_some());
        assert!(visual.debug_bounds(star(2)).is_none());
    }

    #[gpui::test]
    fn remote_prefixed_model_is_favorited_and_picked_by_its_full_id(cx: &mut gpui::TestAppContext) {
        const REMOTE: &str = "hermes:example-vendor:example-model";
        cx.update(|cx| cx.set_global(crate::settings::Preferences::default()));
        let (window, picks, _events) =
            rendered_picker(cx, Kind::Hermes, "remote://env/home/code", &[REMOTE]);
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        // Default (0), then the host's model (1).
        click_star(visual, 1);
        visual.update(|_, cx| {
            assert_eq!(favorites(cx), vec![("hermes".into(), Some(REMOTE.into()))])
        });
        window
            .update(visual, |list, _, cx| {
                list.tab = ModelTab::Favorites;
                let entries = list.entries(cx);
                assert_eq!(entries.len(), 1);
                assert_eq!(entries[0].kind, Kind::Hermes);
                assert_eq!(entries[0].id.as_deref(), Some(REMOTE));
                assert!(entries[0].enabled);
                list.pick(0, cx);
                cx.notify();
            })
            .unwrap();
        assert_eq!(*picks.borrow(), vec![("hermes", Some(REMOTE.to_owned()))]);
        // Toggling again from the Favorites row removes it.
        click_star(visual, 0);
        visual.update(|_, cx| assert!(favorites(cx).is_empty()));
        window
            .update(visual, |list, _, cx| {
                assert!(list.entries(cx).is_empty());
                assert!(!list.favorite(Kind::Hermes, Some(REMOTE), cx));
            })
            .unwrap();
    }

    /// An OMP picker whose models come from three providers, one of them twice.
    fn sourced_picker(
        cx: &mut gpui::TestAppContext,
    ) -> (gpui::WindowHandle<ModelList>, Picks, Subscription) {
        cx.update(|cx| cx.set_global(crate::settings::Preferences::default()));
        let picker = rendered_picker(
            cx,
            Kind::Omp,
            "/work",
            &[
                "openrouter/opus",
                "anthropic/opus",
                "anthropic/sonnet",
                "commandcode/vendor/flash",
            ],
        );
        picker
            .0
            .update(cx, |list, _, cx| {
                for model in &mut list.catalogs[0].1 {
                    model.name = model.id.rsplit('/').next().unwrap().into();
                }
                cx.notify();
            })
            .unwrap();
        picker
    }
    fn strip(list: &ModelList, cx: &gpui::App) -> Vec<(String, usize)> {
        list.source_tabs(cx)
            .iter()
            .map(|tab| (tab.label().to_string(), tab.count))
            .collect()
    }
    fn ids(list: &ModelList, cx: &gpui::App) -> Vec<String> {
        list.entries(cx)
            .into_iter()
            .map(|entry| entry.id.unwrap_or_else(|| "default".into()))
            .collect()
    }
    fn search(list: &mut ModelList, text: &str, cx: &mut Context<ModelList>) {
        list.search
            .update(cx, |search, cx| search.set_text(text.into(), cx));
    }
    fn tabs(expected: &[(&str, usize)]) -> Vec<(String, usize)> {
        expected
            .iter()
            .map(|(name, count)| ((*name).to_owned(), *count))
            .collect()
    }

    #[gpui::test]
    fn a_provider_tab_narrows_the_list_to_its_models(cx: &mut gpui::TestAppContext) {
        let (window, picks, _events) = sourced_picker(cx);
        window
            .update(cx, |list, _, cx| {
                assert_eq!(
                    strip(list, cx),
                    tabs(&[
                        ("All", 4),
                        ("Anthropic", 2),
                        ("commandcode", 1),
                        ("OpenRouter", 1)
                    ])
                );
                let entries = list.entries(cx);
                assert_eq!(list.source_note(&entries[0]), None, "Default has none");
                assert_eq!(list.source_note(&entries[1]).as_deref(), Some("OpenRouter"));
                assert_eq!(entries[1].full_name(), "opus, OpenRouter");
            })
            .unwrap();
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.refresh().unwrap();
        let anthropic = visual.debug_bounds("model-source-1").unwrap();
        visual.simulate_click(anthropic.center(), Default::default());
        visual.refresh().unwrap();
        window
            .update(visual, |list, _, cx| {
                assert_eq!(ids(list, cx), ["anthropic/opus", "anthropic/sonnet"]);
                // The strip says it once, so the rows don't repeat it.
                assert_eq!(list.source_note(&list.entries(cx)[0]), None);
                list.pick(0, cx);
            })
            .unwrap();
        assert_eq!(
            picks.borrow().as_slice(),
            [("omp", Some("anthropic/opus".to_owned()))]
        );
        let all = visual.debug_bounds("model-source-0").unwrap();
        visual.simulate_click(all.center(), Default::default());
        window
            .update(visual, |list, _, cx| assert_eq!(ids(list, cx).len(), 5))
            .unwrap();
    }

    #[gpui::test]
    fn search_finds_a_provider_and_counts_matches_per_provider(cx: &mut gpui::TestAppContext) {
        let (window, _, _events) = sourced_picker(cx);
        window
            .update(cx, |list, _, cx| {
                search(list, "openrouter", cx);
                assert_eq!(ids(list, cx), ["openrouter/opus"]);
                search(list, "opus anthropic", cx);
                assert_eq!(ids(list, cx), ["anthropic/opus"]);
                search(list, "opus", cx);
                assert_eq!(
                    strip(list, cx),
                    tabs(&[
                        ("All", 2),
                        ("Anthropic", 1),
                        ("commandcode", 0),
                        ("OpenRouter", 1)
                    ])
                );
                // The search runs within the chosen provider.
                list.select_source(Some("openrouter".into()), cx);
                assert_eq!(ids(list, cx), ["openrouter/opus"]);
                search(list, "sonnet", cx);
                assert!(ids(list, cx).is_empty());
            })
            .unwrap();
    }

    #[gpui::test]
    fn option_arrows_move_through_the_providers(cx: &mut gpui::TestAppContext) {
        let (window, _, _events) = sourced_picker(cx);
        cx.update(crate::input::bind);
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        window
            .update(visual, |list, window, cx| {
                window.focus(&list.search_focus(cx), cx)
            })
            .unwrap();
        visual.refresh().unwrap();
        let mut press = |keys: &str| {
            visual.simulate_keystrokes(keys);
            window
                .update(visual, |list, _, _| list.source.clone())
                .unwrap()
        };
        assert_eq!(press("alt-up"), None);
        assert_eq!(press("alt-down").as_deref(), Some("anthropic"));
        assert_eq!(
            press("alt-down alt-down alt-down").as_deref(),
            Some("openrouter")
        );
        assert_eq!(press("down").as_deref(), Some("openrouter"));
        assert_eq!(press("alt-up").as_deref(), Some("commandcode"));
    }

    #[gpui::test]
    fn one_provider_or_another_harness_gets_no_strip(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| cx.set_global(crate::settings::Preferences::default()));
        let (window, _, _events) =
            rendered_picker(cx, Kind::Pi, "/work", &["explabs/luna", "explabs/flash"]);
        window
            .update(cx, |list, _, cx| {
                assert!(list.source_tabs(cx).is_empty());
                let entries = list.entries(cx);
                assert_eq!(list.source_note(&entries[1]).as_deref(), Some("explabs"));
            })
            .unwrap();
        let (window, _, _events) =
            rendered_picker(cx, Kind::OpenCode, "/work", &["a/model", "b/model"]);
        window
            .update(cx, |list, _, cx| {
                assert!(list.source_tabs(cx).is_empty());
                assert_eq!(list.source_note(&list.entries(cx)[1]), None);
            })
            .unwrap();
    }

    #[gpui::test]
    fn a_provider_a_refresh_dropped_stops_filtering(cx: &mut gpui::TestAppContext) {
        let (window, _, _events) = sourced_picker(cx);
        window
            .update(cx, |list, window, cx| {
                list.select_source(Some("openrouter".into()), cx);
                list.catalogs[0]
                    .1
                    .retain(|model| !model.id.starts_with("openrouter"));
                assert_eq!(ids(list, cx).len(), 4);
                let entries = list.entries(cx);
                assert!(list.source_note(&entries[1]).is_some());
                // Another tab starts from all of its providers.
                list.select_source(Some("anthropic".into()), cx);
                list.select_tab(ModelTab::Favorites, window, cx);
                list.select_tab(ModelTab::Harness(Kind::Omp), window, cx);
                assert_eq!(list.source, None);
            })
            .unwrap();
    }

    #[gpui::test]
    fn favorites_say_which_provider_a_model_comes_from(cx: &mut gpui::TestAppContext) {
        let (window, _, _events) = sourced_picker(cx);
        window
            .update(cx, |list, window, cx| {
                list.toggle_favorite(Kind::Omp, Some("anthropic/opus".into()), cx);
                list.toggle_favorite(Kind::Omp, Some("openrouter/opus".into()), cx);
                list.select_tab(ModelTab::Favorites, window, cx);
                let notes: Vec<_> = list
                    .entries(cx)
                    .iter()
                    .filter_map(|entry| list.source_note(entry))
                    .collect();
                assert_eq!(notes, ["Anthropic", "OpenRouter"]);
                assert!(list.source_tabs(cx).is_empty());
                search(list, "openrouter", cx);
                assert_eq!(ids(list, cx), ["openrouter/opus"]);
            })
            .unwrap();
    }

    /// A picker that may widen, with one model called `name`.
    fn widening_picker(
        cx: &mut gpui::TestAppContext,
        name: &str,
    ) -> (gpui::WindowHandle<ModelList>, Picks, Subscription) {
        cx.update(|cx| {
            cx.set_reduce_motion(true);
            cx.set_global(crate::settings::Preferences::default());
        });
        let picker = rendered_picker(cx, Kind::Codex, "/work", &["model"]);
        picker
            .0
            .update(cx, |list, _, cx| {
                list.catalogs[0].1[0].name = name.into();
                list.widening = Some(Widening::new(true));
                cx.notify();
            })
            .unwrap();
        picker
    }
    fn width(window: gpui::WindowHandle<ModelList>, cx: &mut gpui::VisualTestContext) -> f32 {
        cx.refresh().unwrap();
        window
            .update(cx, |list, _, _| list.widening.as_ref().unwrap().to)
            .unwrap()
    }

    #[gpui::test]
    fn the_card_stays_as_it_is_when_every_name_fits(cx: &mut gpui::TestAppContext) {
        let (window, _, _events) = widening_picker(cx, "Sonnet");
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        assert_eq!(width(window, visual), Widening::REST);
        let list = visual.debug_bounds("model-list").unwrap();
        visual.simulate_mouse_move(list.center(), None, Default::default());
        assert_eq!(width(window, visual), Widening::REST);
        let mut hovered = |x: gpui::Pixels| {
            visual.simulate_mouse_move(gpui::point(x, list.center().y), None, Default::default());
            visual.refresh().unwrap();
            window
                .update(visual, |list, _, _| list.widening.as_ref().unwrap().hovered)
                .unwrap()
        };
        assert!(hovered(list.center().x), "the list is under the pointer");
        assert!(hovered(px(20.)), "the rail is still inside the card");
        assert!(!hovered(list.right() + px(60.)), "the pointer left");
        assert!(!hovered(px(20.)), "the rail alone doesn't widen it");
    }

    #[gpui::test]
    fn widening_fits_the_longest_name_up_to_the_limit(cx: &mut gpui::TestAppContext) {
        let (window, _, _events) = widening_picker(cx, "Sonnet");
        window
            .update(cx, |list, window, cx| {
                let short = list.widest_row(&list.entries(cx), window);
                list.catalogs[0].1[0].name = "DeepSeek V4.1 Flash 1017 Uncensored".into();
                let long = list.widest_row(&list.entries(cx), window);
                assert!(short < Widening::REST && long > short, "{short} {long}");
                // Being the current model takes room for its check too.
                list.current = Some("model".into());
                assert_eq!(list.widest_row(&list.entries(cx), window), long + ROW_CHECK);
            })
            .unwrap();
    }

    #[test]
    fn widening_never_leaves_the_window_or_flips_the_card() {
        let card = |left: f32, from_right: bool| {
            let widening = Widening::new(from_right);
            widening.bounds.set(Some(gpui::Bounds::new(
                gpui::point(px(left), px(0.)),
                gpui::size(px(Widening::REST), px(440.)),
            )));
            widening
        };
        let most = MODEL_LIST_MAX_WIDTH - CARD_RULES;
        assert_eq!(card(500., false).room(1600.), most);
        // Not enough room to the right, then to the left.
        assert_eq!(card(500., false).room(900.), 391.);
        assert_eq!(card(60., false).room(1600.), 359.);
        assert_eq!(card(8., false).room(316.), Widening::REST);
        // Hung from the right, the room to the right doesn't count.
        assert_eq!(card(500., true).room(820.), most);
        assert_eq!(Widening::new(true).room(1600.), Widening::REST);
    }

    #[gpui::test]
    fn the_pointer_widens_the_list_and_leaving_settles_it(cx: &mut gpui::TestAppContext) {
        let (window, _, _events) =
            widening_picker(cx, "A model with a name far too long for the resting card");
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.refresh().unwrap();
        // Give the card room on its left, which its corner of the test window
        // doesn't have.
        let place = |cx: &mut gpui::VisualTestContext, hovering: bool| {
            window
                .update(cx, |list, window, cx| {
                    let widening = list.widening.as_mut().unwrap();
                    widening.bounds.set(Some(gpui::Bounds::new(
                        gpui::point(px(900.), px(0.)),
                        gpui::size(px(Widening::REST), px(440.)),
                    )));
                    if hovering {
                        list.hover_list(cx);
                    } else {
                        list.leave_card(cx);
                    }
                    let entries = list.entries(cx);
                    list.content_width(&entries, window, cx).unwrap()
                })
                .unwrap()
        };
        let wide = place(visual, true);
        assert!(wide > Widening::REST, "{wide}");
        // A search that leaves only short names keeps the edge where it is.
        window
            .update(visual, |list, _, cx| search(list, "default", cx))
            .unwrap();
        assert_eq!(place(visual, true), wide);
        assert_eq!(place(visual, false), Widening::REST);
    }

    #[gpui::test]
    fn antigravity_separates_gemini_from_claude_and_gpt_oss_models(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| {
            let mut prefs = crate::settings::Preferences::default();
            // Even when a Claude model is a recent pick, Gemini models stay
            // grouped above the divider and Claude/GPT-OSS stay below it.
            prefs.recent_models.push(crate::settings::ModelChoice {
                provider: "antigravity".into(),
                model: Some("claude-sonnet-5-5".into()),
            });
            cx.set_global(prefs);
        });
        let (window, _, _events) = rendered_picker(
            cx,
            Kind::Antigravity,
            "/work",
            &[
                "gemini-4-neon",
                "gemini-3.8-flash",
                "claude-opus-5-5",
                "claude-sonnet-5-5",
                "gpt-oss-120b-medium",
            ],
        );
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.refresh().unwrap();
        window
            .update(visual, |list, _, cx| {
                assert_eq!(
                    ids(list, cx),
                    [
                        "default",
                        "gemini-4-neon",
                        "gemini-3.8-flash",
                        "claude-sonnet-5-5",
                        "claude-opus-5-5",
                        "gpt-oss-120b-medium",
                    ]
                );
                let entries = list.entries(cx);
                assert_eq!(antigravity_separator_before(list.tab, &entries), Some(3));
            })
            .unwrap();
        assert!(visual.debug_bounds("model-group-separator").is_some());

        // Narrowing search to only Claude hides the separator.
        window
            .update(visual, |list, _, cx| search(list, "claude", cx))
            .unwrap();
        visual.refresh().unwrap();
        window
            .update(visual, |list, _, cx| {
                assert_eq!(ids(list, cx), ["claude-sonnet-5-5", "claude-opus-5-5"]);
                assert_eq!(
                    antigravity_separator_before(list.tab, &list.entries(cx)),
                    None
                );
            })
            .unwrap();
        assert!(visual.debug_bounds("model-group-separator").is_none());

        // Narrowing search to only Gemini hides the separator too.
        window
            .update(visual, |list, _, cx| search(list, "gemini", cx))
            .unwrap();
        visual.refresh().unwrap();
        assert!(visual.debug_bounds("model-group-separator").is_none());

        // Clearing search restores the divider.
        window
            .update(visual, |list, _, cx| search(list, "", cx))
            .unwrap();
        visual.refresh().unwrap();
        assert!(visual.debug_bounds("model-group-separator").is_some());
    }
}

fn search_field<T: 'static>(
    label: &'static str,
    placeholder: &'static str,
    placeholder_alpha: f32,
    cx: &mut Context<T>,
) -> Entity<input::Input> {
    cx.new(|cx| input::Input::field(label, placeholder, content(placeholder_alpha), cx))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ModelTab {
    Favorites,
    Harness(Kind),
}

struct ModelEntry {
    kind: Kind,
    id: Option<String>,
    name: SharedString,
    enabled: bool,
}
impl ModelEntry {
    /// The model provider behind a Pi or OMP model.
    fn source(&self) -> Option<&str> {
        model_source(self.kind, self.id.as_deref()?)
    }
    /// Every word of the query is somewhere in the row's name, its harness,
    /// or the provider it comes from.
    fn matches(&self, query: &str) -> bool {
        let mut text = format!("{} {}", self.name, self.kind.label());
        if let (Some(source), Some(id)) = (self.source(), &self.id) {
            text.push_str(&format!(" {} {id}", source_label(source)));
        }
        let text = text.to_lowercase();
        query.split_whitespace().all(|word| text.contains(word))
    }
    /// What the row is called where its provider isn't otherwise shown.
    fn full_name(&self) -> SharedString {
        match self.source() {
            Some(source) => format!("{}, {}", self.name, source_label(source)).into(),
            None => self.name.clone(),
        }
    }
}

const SOURCE_STRIP_HEIGHT: f32 = 37.;
/// ModelFlyout's card, and how far it widens to show a long name.
pub(crate) const MODEL_LIST_WIDTH: f32 = 310.;
pub(crate) const MODEL_LIST_MAX_WIDTH: f32 = 560.;
/// The card's 1px rule on both sides.
const CARD_RULES: f32 = 2.;
/// Beside a row's text: the rail, the list's and the row's padding, the star.
const ROW_CHROME: f32 = 44. + 8. + 8. + 12. + 24.;
const ROW_CHECK: f32 = 24.;
const NOTE_MAX_WIDTH: f32 = 112.;
/// The same curve as a popover's entrance.
const WIDEN: f32 = 0.17;

/// A card that widens under the pointer and settles back when it leaves.
struct Widening {
    /// The content's width at the end of the motion, and at its start.
    to: f32,
    from: f32,
    started: Option<std::time::Instant>,
    hovered: bool,
    /// The card hangs from its right edge, so it only grows leftwards.
    from_right: bool,
    bounds: crate::popover::AnchorSlot,
}
impl Widening {
    const REST: f32 = MODEL_LIST_WIDTH - CARD_RULES;

    fn new(from_right: bool) -> Self {
        Self {
            to: Self::REST,
            from: Self::REST,
            started: None,
            hovered: false,
            from_right,
            bounds: Default::default(),
        }
    }
    /// The width to draw now, and whether it is still moving.
    fn now(&self, reduced: bool) -> (f32, bool) {
        let elapsed = self.started.map(|at| at.elapsed().as_secs_f32());
        match elapsed {
            Some(elapsed) if !reduced && elapsed < WIDEN => {
                let t = crate::reveal::bezier(elapsed / WIDEN, 0.16, 1., 0.3, 1.);
                (self.from + (self.to - self.from) * t, true)
            }
            _ => (self.to, false),
        }
    }
    fn go(&mut self, to: f32, reduced: bool) {
        if to != self.to {
            self.from = self.now(reduced).0;
            self.to = to;
            self.started = Some(std::time::Instant::now());
        }
    }
    /// The widest content that stays in the window. A flyout may hang off
    /// either side of its menu, so it is held to the room on both: growing
    /// must never flip the card out from under the pointer.
    fn room(&self, viewport: f32) -> f32 {
        let Some(bounds) = self.bounds.get() else {
            return Self::REST;
        };
        let margin = 8. + CARD_RULES / 2.;
        let leftwards = f32::from(bounds.right()) - margin;
        let rightwards = viewport - margin - f32::from(bounds.left());
        let room = if self.from_right {
            leftwards
        } else {
            leftwards.min(rightwards)
        };
        room.clamp(Self::REST, MODEL_LIST_MAX_WIDTH - CARD_RULES)
    }
}

/// A model provider in the strip under the search field, and how many of its
/// models match the search. `None` is all of them.
#[derive(Debug, PartialEq)]
struct SourceTab {
    source: Option<String>,
    count: usize,
}
impl SourceTab {
    fn label(&self) -> SharedString {
        self.source
            .as_deref()
            .map_or_else(|| "All".into(), source_label)
    }
}

/// The model the next turn uses; `None` is the provider's default.
pub(crate) struct ModelPicked(pub Kind, pub Option<String>);

/// ModelFlyout: providers down a rail on the left, a search field over the
/// selected provider's models on the right. Switching providers is available
/// between turns.
pub(crate) struct ModelList {
    provider: Kind,
    remote_project: Option<String>,
    remote_providers: Option<Vec<Kind>>,
    current: Option<String>,
    profiles: std::collections::HashMap<Kind, monocode_core::accounts::Profile>,
    catalogs: Vec<(Kind, Vec<Model>)>,
    errors: Vec<(Kind, String)>,
    loading: Vec<Kind>,
    missing: Vec<Kind>,
    switch_allowed: bool,
    hidden: Vec<String>,
    /// QuickModelSelector.tsx: providers as tabs above the search and list.
    quick: bool,
    tab: ModelTab,
    /// The model provider the list is narrowed to; `None` shows them all.
    source: Option<String>,
    source_scroll: ScrollHandle,
    list_scroll: ScrollHandle,
    /// Set where the card may widen; elsewhere the host sets the width.
    widening: Option<Widening>,
    highlighted: usize,
    search: Entity<input::Input>,
    _changed: Subscription,
}
impl EventEmitter<ModelPicked> for ModelList {}
impl ModelList {
    pub(crate) fn new_for(
        provider: Kind,
        current: Option<String>,
        project: &str,
        profile: monocode_core::accounts::Profile,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut profiles = crate::accounts::get(cx)
            .map(|center| {
                Kind::ALL
                    .into_iter()
                    .map(|kind| (kind, center.read(cx).selected(kind, project)))
                    .collect::<std::collections::HashMap<_, _>>()
            })
            .unwrap_or_default();
        profiles.insert(provider, profile);
        let search = search_field("Search models", "Search models", 0.4, cx);
        let changed = cx.subscribe(&search, |this, _, _: &input::Changed, cx| {
            this.highlighted = this.current_index(cx);
            this.list_scroll.set_offset(Default::default());
            cx.notify();
        });
        let mut list = Self {
            provider,
            remote_project: monocode_core::remote::parse_remote_path(project)
                .map(|_| project.to_owned()),
            remote_providers: None,
            current,
            profiles,
            catalogs: Vec::new(),
            errors: Vec::new(),
            loading: Vec::new(),
            missing: Vec::new(),
            switch_allowed: true,
            hidden: Vec::new(),
            quick: false,
            tab: cx
                .try_global::<crate::settings::Preferences>()
                .and_then(|prefs| prefs.model_picker_tab.as_deref())
                .map(|tab| {
                    if tab == "favorites" {
                        ModelTab::Favorites
                    } else {
                        ModelTab::Harness(Kind::parse(tab).unwrap_or(provider))
                    }
                })
                .unwrap_or(ModelTab::Harness(provider)),
            source: None,
            source_scroll: ScrollHandle::new(),
            list_scroll: ScrollHandle::new(),
            widening: None,
            highlighted: 0,
            search,
            _changed: changed,
        };
        if let Some(catalog) = list
            .remote_project
            .as_deref()
            .and_then(catalog::cached_remote_catalog)
        {
            list.apply_remote_catalog(catalog);
        } else if list.remote_project.is_none() {
            // Saved catalogs open the list ready. Only the refresh button, a
            // CLI update or a sign-in asks a CLI again.
            for kind in Kind::ALL {
                let profile = list.profiles.get(&kind).cloned().unwrap_or_default();
                if let Some(models) = catalog::cached_models_for(kind, &profile) {
                    list.catalogs.push((kind, models));
                    list.forget_unlisted_recents(kind, cx);
                }
            }
        }
        list.highlighted = list.current_index(cx);
        list.probe_installed(cx);
        let first = match list.tab {
            ModelTab::Harness(kind) => kind,
            ModelTab::Favorites => provider,
        };
        if !list.has_catalog(first) {
            list.discover(first, cx);
        }
        list
    }
    pub(crate) fn hide_providers(mut self, hidden: Vec<String>) -> Self {
        if self.remote_project.is_some() {
            return self;
        }
        if let ModelTab::Harness(kind) = self.tab
            && kind != self.provider
            && hidden.iter().any(|id| id == kind.id())
        {
            self.tab = ModelTab::Favorites;
        }
        self.hidden = hidden;
        self
    }
    /// The card widens under the pointer until the names it lists fit.
    pub(crate) fn widening(mut self, from_right: bool) -> Self {
        self.widening = Some(Widening::new(from_right));
        self
    }
    fn hover_list(&mut self, cx: &mut Context<Self>) {
        if let Some(widening) = &mut self.widening
            && !widening.hovered
        {
            widening.hovered = true;
            cx.notify();
        }
    }
    fn leave_card(&mut self, cx: &mut Context<Self>) {
        let reduced = cx.reduce_motion();
        if let Some(widening) = &mut self.widening
            && widening.hovered
        {
            widening.hovered = false;
            widening.go(Widening::REST, reduced);
            cx.notify();
        }
    }
    /// The content's width this frame, widening while the pointer is in. It
    /// only ever grows until the pointer leaves, so searching and switching
    /// tabs don't move the edge back and forth.
    fn content_width(
        &mut self,
        entries: &[ModelEntry],
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<f32> {
        let reduced = cx.reduce_motion();
        let hovered = self.widening.as_ref()?.hovered;
        let wanted = if hovered {
            self.widest_row(entries, window)
        } else {
            0.
        };
        let viewport = f32::from(window.viewport_size().width);
        let widening = self.widening.as_mut()?;
        if hovered {
            let to = wanted.min(widening.room(viewport)).max(widening.to);
            widening.go(to, reduced);
        }
        let (width, moving) = widening.now(reduced);
        if moving {
            window.request_animation_frame();
        }
        Some(width)
    }
    /// The content width at which no row's name is cut.
    fn widest_row(&self, entries: &[ModelEntry], window: &Window) -> f32 {
        let style = window.text_style();
        let measure = |text: SharedString, size: f32| {
            let run = gpui::TextRun {
                len: text.len(),
                font: style.font(),
                color: style.color,
                background_color: None,
                underline: None,
                strikethrough: None,
            };
            let line = window
                .text_system()
                .shape_line(text, px(size), &[run], None);
            f32::from(line.width()).ceil()
        };
        entries
            .iter()
            .map(|entry| {
                let note = self
                    .source_note(entry)
                    .map_or(0., |note| measure(note, 11.).min(NOTE_MAX_WIDTH));
                let check = if self.is_current(entry) {
                    ROW_CHECK
                } else {
                    0.
                };
                // A pixel spare: text laid out at exactly its width may cut.
                ROW_CHROME + measure(entry.name.clone(), 13.) + note + check + 1.
            })
            .fold(0., f32::max)
    }
    /// The quick composer's inline selector: providers in a row of tabs,
    /// a favorite star on every model, and no hover-to-switch.
    pub(crate) fn quick(mut self, cx: &mut Context<Self>) -> Self {
        self.quick = true;
        self.search.update(cx, |search, cx| {
            search.set_placeholder("Search models…", cx)
        });
        self
    }
    /// Follow a pick made through this list, keeping it open.
    pub(crate) fn set_current(
        &mut self,
        kind: Kind,
        model: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.provider = kind;
        self.current = model;
        cx.notify();
    }
    /// The live catalog entry behind a choice, once discovery has run.
    pub(crate) fn catalog_model(&self, kind: Kind, id: Option<&str>) -> Option<&Model> {
        let models = &self.catalogs.iter().find(|(k, _)| *k == kind)?.1;
        match id {
            Some(id) => models.iter().find(|m| m.id == id),
            None => models.iter().find(|m| m.default).or(models.first()),
        }
    }
    /// Whether a saved choice names this row. Only a remote catalog spells
    /// models differently from what was saved.
    fn same_choice(&self, kind: Kind, saved: Option<&str>, row: Option<&str>) -> bool {
        match (saved, row) {
            (Some(saved), Some(row)) if self.remote_project.is_some() => {
                same_model(kind, saved, row)
            }
            _ => saved == row,
        }
    }
    fn favorite(&self, kind: Kind, id: Option<&str>, cx: &gpui::App) -> bool {
        cx.try_global::<crate::settings::Preferences>()
            .is_some_and(|prefs| {
                prefs.favorite_models.iter().any(|c| {
                    c.provider == kind.id() && self.same_choice(kind, c.model.as_deref(), id)
                })
            })
    }
    fn toggle_favorite(&mut self, kind: Kind, id: Option<String>, cx: &mut Context<Self>) {
        if !cx.has_global::<crate::settings::Preferences>() {
            return;
        }
        let saved: Vec<_> = cx
            .global::<crate::settings::Preferences>()
            .favorite_models
            .iter()
            .filter(|c| {
                c.provider != kind.id()
                    || !self.same_choice(kind, c.model.as_deref(), id.as_deref())
            })
            .cloned()
            .collect();
        cx.update_global::<crate::settings::Preferences, _>(|prefs, _| {
            let before = prefs.favorite_models.len();
            prefs.favorite_models = saved;
            if prefs.favorite_models.len() == before {
                prefs.favorite_models.push(crate::settings::ModelChoice {
                    provider: kind.id().into(),
                    model: id,
                });
            }
        });
        cx.notify();
    }
    pub(crate) fn allow_provider_switch(mut self, allowed: bool) -> Self {
        self.switch_allowed = allowed;
        self
    }
    /// Like the Tauri picker, hide providers whose CLI isn't installed once the
    /// probe settles. The session's own provider always stays.
    fn probe_installed(&mut self, cx: &mut Context<Self>) {
        if cfg!(test) || self.remote_project.is_some() {
            return;
        }
        let work = cx.background_executor().spawn(async move {
            Kind::ALL
                .into_iter()
                .filter(|kind| monocode_core::provider::resolve(*kind).is_none())
                .collect::<Vec<_>>()
        });
        cx.spawn(async move |this, cx| {
            let missing = work.await;
            let _ = this.update(cx, |this, cx| {
                for kind in missing {
                    if !this.missing.contains(&kind) {
                        this.missing.push(kind);
                    }
                }
                if let ModelTab::Harness(selected) = this.tab
                    && selected != this.provider
                    && this.missing.contains(&selected)
                {
                    this.tab = ModelTab::Harness(this.provider);
                }
                if this.query(cx).is_empty() {
                    this.highlighted = this.current_index(cx);
                }
                cx.notify();
            });
        })
        .detach();
    }
    fn apply_remote_catalog(&mut self, catalog: catalog::RemoteCatalog) {
        self.missing = Kind::ALL
            .into_iter()
            .filter(|kind| !catalog.providers.contains(kind))
            .collect();
        self.remote_providers = Some(catalog.providers);
        self.catalogs = catalog.models.into_iter().collect();
        self.errors = catalog.errors.into_iter().collect();
        if let ModelTab::Harness(selected) = self.tab
            && self.missing.contains(&selected)
            && selected != self.provider
        {
            self.tab = ModelTab::Harness(self.provider);
        }
    }
    /// Whether the picker has a catalog to list for `kind`.
    fn has_catalog(&self, kind: Kind) -> bool {
        if self.remote_project.is_some() {
            self.remote_providers.is_some()
        } else {
            self.catalogs.iter().any(|(k, _)| *k == kind)
        }
    }
    /// A recent the provider's catalog no longer lists is gone for good: it
    /// would otherwise show as a raw ID and could start new chats.
    fn forget_unlisted_recents(&self, kind: Kind, cx: &mut gpui::App) {
        if self.remote_project.is_some() || !cx.has_global::<crate::settings::Preferences>() {
            return;
        }
        let Some((_, models)) = self.catalogs.iter().find(|(k, _)| *k == kind) else {
            return;
        };
        let listed = |id: &str| listed(models, id);
        let stale = cx
            .global::<crate::settings::Preferences>()
            .recent_models
            .iter()
            .any(|c| c.provider == kind.id() && c.model.as_deref().is_some_and(|id| !listed(id)));
        if stale {
            cx.update_global::<crate::settings::Preferences, _>(|prefs, _| {
                prefs.recent_models.retain(|c| {
                    c.provider != kind.id() || c.model.as_deref().is_none_or(|id| listed(id))
                });
            });
        }
    }
    /// The providers the refresh button asks again: the open one, or every
    /// provider with a favorite.
    fn refresh_targets(&self, cx: &gpui::App) -> Vec<Kind> {
        match self.tab {
            ModelTab::Harness(kind) => vec![kind],
            ModelTab::Favorites => {
                let mut kinds: Vec<Kind> = cx
                    .try_global::<crate::settings::Preferences>()
                    .into_iter()
                    .flat_map(|prefs| &prefs.favorite_models)
                    .filter_map(|choice| Kind::parse(&choice.provider))
                    .filter(|kind| !self.missing.contains(kind))
                    .collect();
                kinds.sort_by_key(|kind| kind.id());
                kinds.dedup();
                kinds
            }
        }
    }
    fn refreshing(&self, cx: &gpui::App) -> bool {
        self.refresh_targets(cx)
            .iter()
            .any(|kind| self.loading.contains(kind))
    }
    /// Ask the providers' CLIs (or the host) for their catalogs again.
    fn refresh(&mut self, cx: &mut Context<Self>) {
        if self.remote_project.is_some() {
            self.fetch(self.provider, true, cx);
        } else {
            for kind in self.refresh_targets(cx) {
                self.fetch(kind, true, cx);
            }
        }
        cx.notify();
    }
    fn discover(&mut self, kind: Kind, cx: &mut Context<Self>) {
        self.fetch(kind, false, cx);
    }
    fn fetch(&mut self, kind: Kind, force: bool, cx: &mut Context<Self>) {
        if cfg!(test) || self.loading.contains(&kind) {
            return;
        }
        if let Some(project) = self.remote_project.clone() {
            self.loading = Kind::ALL.to_vec();
            let work = cx.background_executor().spawn(async move {
                if force {
                    catalog::refresh_remote_catalog(&project)
                } else {
                    catalog::remote_catalog(&project)
                }
            });
            cx.spawn(async move |this, cx| {
                let result = work.await;
                let _ = this.update(cx, |this, cx| {
                    // A refresh behind a cached catalog leaves the arrow keys'
                    // row where it was.
                    let highlighted = this
                        .remote_providers
                        .is_some()
                        .then(|| this.entries(cx).into_iter().nth(this.highlighted))
                        .flatten();
                    this.loading.clear();
                    match result {
                        Ok(catalog) => this.apply_remote_catalog(catalog),
                        Err(error) => {
                            this.errors = Kind::ALL
                                .into_iter()
                                .map(|kind| (kind, error.clone()))
                                .collect();
                        }
                    }
                    this.highlighted = highlighted
                        .and_then(|row| {
                            this.entries(cx)
                                .iter()
                                .position(|entry| entry.kind == row.kind && entry.id == row.id)
                        })
                        .unwrap_or_else(|| this.current_index(cx));
                    cx.notify();
                });
            })
            .detach();
            return;
        }
        self.loading.push(kind);
        self.errors.retain(|(k, _)| *k != kind);
        let work = cx.background_executor().spawn({
            let profile = self.profiles.get(&kind).cloned().unwrap_or_default();
            async move {
                let result = if force {
                    catalog::refresh_models_for(kind, &profile)
                } else {
                    catalog::models_for(kind, &profile)
                };
                // Missing is a fact about the binary, not about the message it
                // produced. Resolve on the worker so the UI never probes paths.
                let missing = result.is_err() && provider::resolve(kind).is_none();
                (result, missing)
            }
        });
        cx.spawn(async move |this, cx| {
            let (result, missing) = work.await;
            let _ = this.update(cx, |this, cx| {
                this.loading.retain(|k| *k != kind);
                match result {
                    Ok(models) => {
                        this.catalogs.retain(|(k, _)| *k != kind);
                        this.catalogs.push((kind, models));
                        this.forget_unlisted_recents(kind, cx);
                    }
                    Err(error) => this.errors.push((kind, error)),
                }
                this.missing.retain(|k| *k != kind);
                if missing {
                    this.missing.push(kind);
                }
                if this.query(cx).is_empty() {
                    this.highlighted = this.current_index(cx);
                }
                cx.notify();
            });
        })
        .detach();
    }
    pub(crate) fn search_focus(&self, cx: &gpui::App) -> FocusHandle {
        self.search.focus_handle(cx)
    }
    fn query(&self, cx: &gpui::App) -> String {
        self.search.read(cx).content.to_lowercase()
    }
    /// The rows on show: those of the chosen provider that match the search.
    fn entries(&self, cx: &gpui::App) -> Vec<ModelEntry> {
        let query = self.query(cx);
        let rows = self.rows(cx);
        let source = self.active_source(&rows).map(str::to_owned);
        rows.into_iter()
            .filter(|row| source.is_none() || row.source() == source.as_deref())
            .filter(|row| row.matches(&query))
            .collect()
    }
    /// The model providers among a tab's rows, by name.
    fn sources(rows: &[ModelEntry]) -> Vec<&str> {
        let mut sources: Vec<_> = rows.iter().filter_map(ModelEntry::source).collect();
        sources.sort_by_cached_key(|source| (source_label(source).to_lowercase(), *source));
        sources.dedup();
        sources
    }
    /// The chosen provider, unless a refresh left it without models.
    fn active_source(&self, rows: &[ModelEntry]) -> Option<&str> {
        let ModelTab::Harness(_) = self.tab else {
            return None;
        };
        self.source
            .as_deref()
            .filter(|source| rows.iter().any(|row| row.source() == Some(*source)))
    }
    /// The strip's tabs; empty unless there is more than one to choose from.
    fn source_tabs(&self, cx: &gpui::App) -> Vec<SourceTab> {
        let ModelTab::Harness(_) = self.tab else {
            return Vec::new();
        };
        let query = self.query(cx);
        let rows = self.rows(cx);
        let sources = Self::sources(&rows);
        if sources.len() < 2 {
            return Vec::new();
        }
        let count = |source: Option<&str>| {
            rows.iter()
                .filter(|row| row.id.is_some() && (source.is_none() || row.source() == source))
                .filter(|row| row.matches(&query))
                .count()
        };
        std::iter::once(None)
            .chain(sources.into_iter().map(Some))
            .map(|source| SourceTab {
                source: source.map(str::to_owned),
                count: count(source),
            })
            .collect()
    }
    fn select_source(&mut self, source: Option<String>, cx: &mut Context<Self>) {
        self.source = source;
        if let Some(ix) = self
            .source_tabs(cx)
            .iter()
            .position(|tab| tab.source == self.source)
        {
            self.source_scroll.scroll_to_item(ix);
        }
        self.list_scroll.set_offset(Default::default());
        self.highlighted = self.current_index(cx);
        cx.notify();
    }
    /// Option-Up and Option-Down move through the providers.
    fn source_key(&mut self, event: &KeyDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        let modifiers = event.keystroke.modifiers;
        if !modifiers.alt || modifiers.control || modifiers.platform || modifiers.shift {
            return;
        }
        let direction = match event.keystroke.key.as_str() {
            "up" => -1,
            "down" => 1,
            _ => return,
        };
        let tabs = self.source_tabs(cx);
        if tabs.is_empty() {
            return;
        }
        cx.stop_propagation();
        let at = tabs
            .iter()
            .position(|tab| tab.source == self.source)
            .unwrap_or(0) as isize;
        let next = (at + direction).clamp(0, tabs.len() as isize - 1) as usize;
        let source = tabs.into_iter().nth(next).and_then(|tab| tab.source);
        self.select_source(source, cx);
    }
    /// Every row of the tab, before the search and the provider narrow them.
    fn rows(&self, cx: &gpui::App) -> Vec<ModelEntry> {
        let ModelTab::Harness(kind) = self.tab else {
            let mut seen: Vec<(Kind, Option<String>)> = Vec::new();
            return cx
                .try_global::<crate::settings::Preferences>()
                .into_iter()
                .flat_map(|prefs| &prefs.favorite_models)
                .filter_map(|choice| {
                    let kind = Kind::parse(&choice.provider)?;
                    if kind != self.provider && self.hidden.iter().any(|id| id == kind.id()) {
                        return None;
                    }
                    let (id, pickable) = self.saved_choice(kind, choice.model.as_deref())?;
                    if seen.contains(&(kind, id.clone())) {
                        return None;
                    }
                    seen.push((kind, id.clone()));
                    let name = self.saved_model_name(kind, id.as_deref());
                    let name: SharedString = format!("{} · {}", kind.label(), name).into();
                    Some(ModelEntry {
                        kind,
                        id,
                        name,
                        enabled: pickable && self.enabled(kind),
                    })
                })
                .collect();
        };
        let enabled = self.enabled(kind);
        let mut entries = vec![ModelEntry {
            kind,
            id: None,
            name: "Default".into(),
            enabled,
        }];
        let local_catalog = self
            .remote_project
            .is_none()
            .then(|| self.catalogs.iter().find(|(k, _)| *k == kind))
            .flatten()
            .map(|(_, models)| models);
        if let Some(prefs) = cx.try_global::<crate::settings::Preferences>() {
            for choice in &prefs.recent_models {
                if choice.provider == kind.id()
                    && let Some(model) = choice.model.as_deref()
                    // Nor is one the provider's catalog has stopped listing.
                    && local_catalog.is_none_or(|models| listed(models, model))
                    // A recent the host doesn't offer, or can't yet be matched
                    // to what it offers, is not a choice on this machine.
                    && let Some((id, true)) = self.saved_choice(kind, choice.model.as_deref())
                    && !entries.iter().any(|entry| entry.id == id)
                {
                    entries.push(ModelEntry {
                        kind,
                        name: self.saved_model_name(kind, id.as_deref()),
                        id,
                        enabled,
                    });
                }
            }
        }
        if let Some((_, catalog)) = self.catalogs.iter().find(|(k, _)| *k == kind) {
            let additional: Vec<_> = catalog
                .iter()
                .filter(|model| {
                    model.id != "default"
                        && !entries
                            .iter()
                            .any(|entry| entry.id.as_deref() == Some(model.id.as_str()))
                })
                .map(|model| ModelEntry {
                    kind,
                    id: Some(model.id.clone()),
                    name: model_display_name(kind, &model.id, &model.name),
                    enabled,
                })
                .collect();
            entries.extend(additional);
        } else if kind == Kind::Claude && self.remote_project.is_none() {
            // Stable CLI aliases remain usable while discovery is loading.
            let additional: Vec<_> = [("sonnet", "Sonnet"), ("opus", "Opus"), ("haiku", "Haiku")]
                .into_iter()
                .filter(|(id, _)| !entries.iter().any(|entry| entry.id.as_deref() == Some(*id)))
                .map(|(id, name)| ModelEntry {
                    kind,
                    id: Some(id.into()),
                    name: name.into(),
                    enabled,
                })
                .collect();
            entries.extend(additional);
        }
        // An override from the environment that the catalog doesn't name.
        if kind == self.provider
            && let Some(id) = &self.current
            && !entries.iter().any(|e| self.is_current(e))
        {
            entries.push(ModelEntry {
                kind,
                id: Some(id.clone()),
                name: model_name(kind, Some(id)),
                enabled,
            });
        }
        // Keep Antigravity's Gemini models ahead of third-party (Claude / GPT-OSS)
        // models so one clean divider always separates the two families, even
        // when a recent pick floats within its own group.
        if kind == Kind::Antigravity {
            let (mut default_and_gemini, other): (Vec<_>, Vec<_>) = entries
                .into_iter()
                .partition(|entry| entry.id.as_deref().is_none_or(antigravity_is_gemini));
            default_and_gemini.extend(other);
            entries = default_and_gemini;
        }
        entries
    }
    /// A saved choice as this picker offers it, and whether it can be picked.
    /// On a remote project that takes the host's catalog: a choice it doesn't
    /// list goes, and one that can't be checked yet can't be picked.
    fn saved_choice(&self, kind: Kind, id: Option<&str>) -> Option<(Option<String>, bool)> {
        let (Some(id), true) = (id, self.remote_project.is_some()) else {
            return Some((id.map(str::to_owned), true));
        };
        match self.catalogs.iter().find(|(k, _)| *k == kind) {
            Some((_, models)) => {
                hosted_model(models, kind, id).map(|model| (Some(model.id.clone()), true))
            }
            None => Some((Some(id.to_owned()), false)),
        }
    }
    fn is_current(&self, entry: &ModelEntry) -> bool {
        entry.kind == self.provider
            && self.same_choice(entry.kind, self.current.as_deref(), entry.id.as_deref())
    }
    fn enabled(&self, kind: Kind) -> bool {
        (kind == self.provider || self.switch_allowed)
            && !self.missing.contains(&kind)
            && (self.remote_project.is_none()
                || self
                    .remote_providers
                    .as_ref()
                    .is_some_and(|providers| providers.contains(&kind)))
    }
    fn saved_model_name(&self, kind: Kind, id: Option<&str>) -> SharedString {
        self.catalogs
            .iter()
            .find(|(provider, _)| *provider == kind)
            .and_then(|(_, models)| models.iter().find(|model| Some(model.id.as_str()) == id))
            .map(|model| model_display_name(kind, &model.id, &model.name))
            .unwrap_or_else(|| model_name(kind, id))
    }
    fn current_index(&self, cx: &gpui::App) -> usize {
        self.entries(cx)
            .iter()
            .position(|entry| self.is_current(entry))
            .unwrap_or(0)
    }
    fn select_tab(&mut self, tab: ModelTab, window: &mut Window, cx: &mut Context<Self>) {
        if self.tab == tab {
            return;
        }
        self.tab = tab;
        self.source = None;
        self.source_scroll.set_offset(Default::default());
        self.list_scroll.set_offset(Default::default());
        if cx.has_global::<crate::settings::Preferences>() {
            cx.update_global::<crate::settings::Preferences, _>(|prefs, _| {
                prefs.model_picker_tab = Some(
                    match tab {
                        ModelTab::Favorites => "favorites",
                        ModelTab::Harness(kind) => kind.id(),
                    }
                    .into(),
                );
            });
        }
        if let ModelTab::Harness(kind) = tab
            && !self.has_catalog(kind)
            && !self.errors.iter().any(|(k, _)| *k == kind)
        {
            self.discover(kind, cx);
        }
        self.search.update(cx, |search, cx| {
            search.take(cx);
        });
        self.highlighted = self.current_index(cx);
        window.focus(&self.search.focus_handle(cx), cx);
        cx.notify();
    }
    fn step(&mut self, direction: isize, cx: &mut Context<Self>) {
        let entries = self.entries(cx);
        let count = entries.len();
        if count > 0 {
            self.highlighted =
                (self.highlighted as isize + direction).clamp(0, count as isize - 1) as usize;
            let scroll_ix = self.highlighted
                + usize::from(
                    antigravity_separator_before(self.tab, &entries)
                        .is_some_and(|sep| self.highlighted >= sep),
                );
            self.list_scroll.scroll_to_item(scroll_ix);
            cx.notify();
        }
    }
    fn pick(&mut self, ix: usize, cx: &mut Context<Self>) {
        if let Some(entry) = self.entries(cx).into_iter().nth(ix)
            && entry.enabled
        {
            remember_model(entry.kind, entry.id.clone(), cx);
            cx.emit(ModelPicked(entry.kind, entry.id));
        }
    }
    /// The provider at the end of a row, where nothing else on screen says it.
    fn source_note(&self, entry: &ModelEntry) -> Option<SharedString> {
        let source = entry.source()?;
        (self.source.as_deref() != Some(source)).then(|| source_label(source))
    }
    /// Pi and OMP: the model providers behind the list, to narrow it to one.
    fn source_strip(&self, tabs: Vec<SourceTab>, cx: &mut Context<Self>) -> Option<AnyElement> {
        if tabs.is_empty() {
            return None;
        }
        let shown = tabs.iter().any(|tab| tab.source == self.source);
        let chips = tabs.into_iter().enumerate().map(|(ix, tab)| {
            let label = tab.label();
            let selected = if shown {
                tab.source == self.source
            } else {
                tab.source.is_none()
            };
            let group: SharedString = format!("model-source-{ix}").into();
            let source = tab.source;
            div()
                .id(("model-source", ix))
                .debug_selector(move || format!("model-source-{ix}"))
                .role(Role::Tab)
                .aria_label(format!("{label}, {} models", tab.count))
                .aria_selected(selected)
                .group(group.clone())
                .cursor_pointer()
                .flex_shrink_0()
                .h(px(24.))
                .px_2()
                .rounded(px(6.))
                .flex()
                .items_center()
                .gap_1()
                .text_size(px(12.))
                .when(selected, |d| d.bg(content(0.12)))
                .when(!selected, |d| d.hover(|s| s.bg(content(0.06))))
                .child(
                    div()
                        .text_color(content(if selected { 1. } else { 0.6 }))
                        .group_hover(group, |s| s.text_color(content(1.)))
                        .child(label),
                )
                .child(div().text_color(content(0.4)).child(tab.count.to_string()))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.select_source(source.clone(), cx);
                    window.focus(&this.search.focus_handle(cx), cx);
                }))
        });
        Some(
            div()
                .flex_shrink_0()
                .h(px(SOURCE_STRIP_HEIGHT))
                .px_2()
                .flex()
                .items_center()
                .border_b_1()
                .border_color(content(0.07))
                // Inset, so a tab scrolled to either end keeps off the edge.
                .child(
                    div()
                        .id("model-sources")
                        .role(Role::TabList)
                        .aria_label("Model providers")
                        .track_scroll(&self.source_scroll)
                        .overflow_x_scroll()
                        .rounded(px(6.))
                        .w_full()
                        .flex()
                        .gap_1()
                        .children(chips),
                )
                .into_any_element(),
        )
    }
    /// The foot of the rail: asks again for the catalogs on show.
    fn refresh_button(&self, cx: &mut Context<Self>) -> AnyElement {
        let refreshing = self.refreshing(cx);
        let label: SharedString = match self.tab {
            ModelTab::Harness(kind) if self.remote_project.is_none() => {
                format!("Refresh {} models", kind.label()).into()
            }
            _ => "Refresh models".into(),
        };
        div()
            .id("refresh-models")
            .debug_selector(|| "refresh-models".into())
            .role(Role::Button)
            .aria_label(if refreshing {
                "Refreshing models".into()
            } else {
                label
            })
            .group("refresh-models")
            .flex_shrink_0()
            .size(px(32.))
            .rounded(px(6.))
            .flex()
            .items_center()
            .justify_center()
            .text_color(content(0.45))
            .when(!refreshing, |d| {
                d.cursor_pointer()
                    .hover(|s| s.bg(content(0.08)).text_color(content(1.)))
                    .on_click(cx.listener(|this, _, _, cx| this.refresh(cx)))
            })
            .child(if refreshing {
                crate::right_panel::spinner("refresh-models-spin", "refresh-cw", 14.)
            } else {
                icon("refresh-cw", 14.).into_any_element()
            })
            .into_any()
    }
    fn tab(&self, tab: ModelTab, cx: &mut Context<Self>) -> AnyElement {
        let selected = self.tab == tab;
        let (id, label): (&'static str, SharedString) = match tab {
            ModelTab::Favorites => ("model-tab-favorites", "Favorites".into()),
            ModelTab::Harness(kind) => (
                if kind == Kind::Claude {
                    "model-tab-claude"
                } else if kind == Kind::Codex {
                    "model-tab-codex"
                } else {
                    kind.id()
                },
                kind.label().into(),
            ),
        };
        div()
            .id(id)
            .role(Role::Tab)
            .aria_label(label)
            .aria_selected(selected)
            .group(id)
            .cursor_pointer()
            .flex_shrink_0()
            .size(px(32.))
            .rounded(px(6.))
            .flex()
            .items_center()
            .justify_center()
            .when(selected, |d| d.bg(content(0.12)))
            .when(!selected, |d| d.hover(|s| s.bg(content(0.08))))
            .child(match tab {
                ModelTab::Favorites => icon(if selected { "star-filled" } else { "star" }, 16.)
                    .text_color(content(if selected { 1. } else { 0.45 }))
                    .group_hover(id, |s| s.text_color(content(1.)))
                    .into_any_element(),
                ModelTab::Harness(kind) => provider_icon(kind.id(), 16.).into_any_element(),
            })
            // Hovering an unselected provider selects it, as in the rail.
            .on_hover(cx.listener(move |this, hovered: &bool, window, cx| {
                if *hovered && !this.quick {
                    this.select_tab(tab, window, cx);
                }
            }))
            .on_click(cx.listener(move |this, _, window, cx| this.select_tab(tab, window, cx)))
            .into_any()
    }
}
/// A row's quiet second fact, kept short so the model's name has the room.
fn row_note(note: SharedString) -> impl IntoElement {
    div()
        .flex_shrink_0()
        .max_w(px(NOTE_MAX_WIDTH))
        .truncate()
        .text_size(px(11.))
        .text_color(content(0.45))
        .child(note)
}
fn antigravity_is_gemini(id: &str) -> bool {
    let native = id.strip_prefix("antigravity:").unwrap_or(id);
    native.starts_with("gemini-")
}

/// Entry index before which the Antigravity model list draws a separator
/// between Gemini models and third-party (Claude / GPT-OSS) models.
fn antigravity_separator_before(tab: ModelTab, entries: &[ModelEntry]) -> Option<usize> {
    if tab != ModelTab::Harness(Kind::Antigravity) {
        return None;
    }
    if !entries
        .iter()
        .any(|entry| entry.id.as_deref().is_some_and(antigravity_is_gemini))
    {
        return None;
    }
    entries.iter().position(|entry| {
        entry
            .id
            .as_deref()
            .is_some_and(|id| !antigravity_is_gemini(id))
    })
}

fn model_group_separator(id: &'static str) -> AnyElement {
    div()
        .id(id)
        .debug_selector(move || id.to_owned())
        .role(Role::Splitter)
        .flex_shrink_0()
        .my_1()
        .mx_2()
        .h(px(1.))
        .bg(content(0.07))
        .into_any_element()
}

impl Render for ModelList {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.quick {
            return self.render_quick(cx);
        }
        let entries = self.entries(cx);
        let width = self.content_width(&entries, window, cx);
        let source_tabs = self.source_tabs(cx);
        let kind = match self.tab {
            ModelTab::Harness(kind) => Some(kind),
            _ => None,
        };
        // A refresh behind rows that are already listed isn't worth a note.
        let loading = kind.is_some_and(|kind| {
            self.loading.contains(&kind) && !self.catalogs.iter().any(|(k, _)| *k == kind)
        });
        let error = kind.and_then(|kind| {
            self.errors
                .iter()
                .find(|(k, _)| *k == kind)
                .map(|(_, error)| error.clone())
        });
        let empty = match (self.tab, self.query(cx).is_empty()) {
            (ModelTab::Favorites, true) if entries.is_empty() => Some("No favorite models"),
            _ if entries.is_empty() => Some("No matching models"),
            _ => None,
        };
        let separator_before = antigravity_separator_before(self.tab, &entries);
        let mut rows: Vec<AnyElement> =
            Vec::with_capacity(entries.len() + usize::from(separator_before.is_some()));
        for (ix, entry) in entries.into_iter().enumerate() {
            if separator_before == Some(ix) {
                rows.push(model_group_separator("model-group-separator"));
            }
            let highlighted = self.highlighted == ix && entry.enabled;
            let current = self.is_current(&entry);
            let starred = self.favorite(entry.kind, entry.id.as_deref(), cx);
            let (star_kind, star_id) = (entry.kind, entry.id.clone());
            let row_group: SharedString = format!("model-row-{ix}").into();
            rows.push(
                div()
                    .id(("model-row", ix))
                    .group(row_group.clone())
                    .flex_shrink_0()
                    .h(px(32.))
                    .rounded(px(8.))
                    .flex()
                    .items_center()
                    .text_size(px(13.))
                    .text_color(content(if entry.enabled { 1. } else { 0.3 }))
                    .when(highlighted, |d| d.bg(content(0.1)))
                    .when(!highlighted && entry.enabled, |d| {
                        d.hover(|s| s.bg(content(0.05)))
                    })
                    .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                        if *hovered {
                            this.highlighted = ix;
                            cx.notify();
                        }
                    }))
                    .child(
                        div()
                            .id(("model-option", ix))
                            .role(Role::ListBoxOption)
                            .aria_label(entry.full_name())
                            .aria_selected(current)
                            .when(!entry.enabled, |d| {
                                d.aria_description(if self.missing.contains(&entry.kind) {
                                    if self.remote_project.is_some() { "This provider is not installed on the connected machine. Install it there, then retry model discovery" } else { "This provider is not installed. Install it, then retry model discovery" }
                                } else {
                                    "Wait for the current turn to finish before switching providers"
                                })
                            })
                            .cursor_pointer()
                            .flex_1()
                            .min_w_0()
                            .h_full()
                            .px_1()
                            .flex()
                            .items_center()
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .px(px(6.))
                                    .truncate()
                                    .child(entry.name.clone()),
                            )
                            .children(self.source_note(&entry).map(row_note))
                            .on_click(cx.listener(move |this, _, _, cx| this.pick(ix, cx))),
                    )
                    .child(
                        div()
                            .id(("model-star", ix))
                            .debug_selector(move || format!("model-star-{ix}"))
                            .role(Role::Button)
                            .aria_label(favorite_label(starred, &entry.full_name()))
                            .cursor_pointer()
                            .size(px(24.))
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .justify_center()
                            // Revealed by hovering the row until it is a favorite.
                            .when(!starred, |d| {
                                d.opacity(0.)
                                    .group_hover(row_group.clone(), |s| s.opacity(1.))
                            })
                            .child(
                                icon(if starred { "star-filled" } else { "star" }, 14.)
                                    .text_color(content(if starred { 0.6 } else { 0.35 })),
                            )
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.toggle_favorite(star_kind, star_id.clone(), cx)
                            })),
                    )
                    .when(current, |d| {
                        d.child(
                            div()
                                .size(px(24.))
                                .flex_shrink_0()
                                .flex()
                                .items_center()
                                .justify_center()
                                .child(icon("check-2", 14.).text_color(content(0.55))),
                        )
                    })
                    .into_any(),
            );
        }
        div()
            .id("model-flyout")
            .role(Role::Dialog)
            .aria_label("Models")
            .size_full()
            .min_h_0()
            .flex()
            .relative()
            .when_some(width, |d, width| d.w(px(width)))
            .children(
                self.widening
                    .as_ref()
                    .map(|widening| widening.bounds.probe()),
            )
            .on_hover(cx.listener(|this, hovered: &bool, _, cx| {
                if !*hovered {
                    this.leave_card(cx);
                }
            }))
            .capture_action(cx.listener(|this, _: &input::Up, _, cx| {
                this.step(-1, cx);
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(|this, _: &input::Down, _, cx| {
                this.step(1, cx);
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(|this, _: &input::Submit, _, cx| {
                this.pick(this.highlighted, cx);
                cx.stop_propagation();
            }))
            .capture_key_down(cx.listener(Self::source_key))
            .child(
                div()
                    .id("model-providers")
                    .role(Role::TabList)
                    .aria_label("Providers")
                    .w(px(44.))
                    .flex_shrink_0()
                    .flex()
                    .flex_col()
                    .overflow_y_scroll()
                    .items_center()
                    .gap_1()
                    .p(px(6.))
                    .border_r_1()
                    .border_color(content(0.07))
                    .child(self.tab(ModelTab::Favorites, cx))
                    .children(
                        Kind::ALL
                            .into_iter()
                            .filter(|kind| {
                                if self.remote_project.is_some() {
                                    *kind == self.provider
                                        || self
                                            .remote_providers
                                            .as_ref()
                                            .is_some_and(|providers| providers.contains(kind))
                                } else {
                                    *kind == self.provider
                                        || (!self.hidden.iter().any(|id| id == kind.id())
                                            && !self.missing.contains(kind))
                                }
                            })
                            .map(|kind| self.tab(ModelTab::Harness(kind), cx)),
                    )
                    .child(div().flex_1().min_h(px(4.)))
                    .child(self.refresh_button(cx)),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .min_h_0()
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap_2()
                            .px_3()
                            .py(px(10.))
                            .border_b_1()
                            .border_color(content(0.07))
                            .text_color(content(1.))
                            .child(icon("search", 14.).text_color(content(0.5)))
                            .child(div().flex_1().min_w_0().child(self.search.clone())),
                    )
                    .children(self.source_strip(source_tabs, cx))
                    .child(
                        div()
                            .id("model-list")
                            .track_scroll(&self.list_scroll)
                            .debug_selector(|| "model-list".into())
                            .on_hover(cx.listener(|this, hovered: &bool, _, cx| {
                                if *hovered {
                                    this.hover_list(cx);
                                }
                            }))
                            .role(Role::ListBox)
                            .aria_label("Models")
                            .flex_1()
                            .min_h_0()
                            .overflow_y_scroll()
                            .p_1()
                            .flex()
                            .flex_col()
                            .when_some(empty, |d, text| {
                                d.child(
                                    div()
                                        .px_2()
                                        .py_3()
                                        .text_size(px(12.))
                                        .text_color(content(0.5))
                                        .child(text),
                                )
                            })
                            .children(rows)
                            .when(loading, |d| {
                                d.child(
                                    div()
                                        .px_2()
                                        .py_2()
                                        .text_size(px(12.))
                                        .text_color(content(0.5))
                                        .child("Loading models…"),
                                )
                            })
                            .when_some(error, |d, error| {
                                d.child(
                                    div()
                                        .px_2()
                                        .py_2()
                                        .text_size(px(12.))
                                        .text_color(content(0.5))
                                        .child(error)
                                        .child(
                                            div()
                                                .id("retry-models")
                                                .role(Role::Button)
                                                .aria_label("Retry model discovery")
                                                .py_2()
                                                .child("Retry")
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    if let Some(kind) = kind {
                                                        this.discover(kind, cx);
                                                        cx.notify();
                                                    }
                                                })),
                                        ),
                                )
                            }),
                    ),
            )
            .into_any_element()
    }
}
impl ModelList {
    fn render_quick(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let entries = self.entries(cx);
        let source_tabs = self.source_tabs(cx);
        let kind = match self.tab {
            ModelTab::Harness(kind) => Some(kind),
            _ => None,
        };
        let loading = kind.is_some_and(|kind| self.loading.contains(&kind));
        let query = !self.query(cx).is_empty();
        let empty = entries.is_empty().then(|| {
            if query {
                "No matching models"
            } else if kind.is_none() {
                "No favorite models"
            } else if loading {
                "Loading models…"
            } else {
                "No models"
            }
        });
        let favorites = kind.is_none();
        let separator_before = antigravity_separator_before(self.tab, &entries);
        let mut rows: Vec<AnyElement> =
            Vec::with_capacity(entries.len() + usize::from(separator_before.is_some()));
        for (ix, entry) in entries.into_iter().enumerate() {
            if separator_before == Some(ix) {
                rows.push(model_group_separator("quick-model-group-separator"));
            }
            let highlighted = self.highlighted == ix;
            let current = self.is_current(&entry);
            let starred = self.favorite(entry.kind, entry.id.as_deref(), cx);
            let (star_kind, star_id) = (entry.kind, entry.id.clone());
            rows.push(
                div()
                    .id(("quick-model", ix))
                    .group("quick-model-row")
                    .flex_shrink_0()
                    .h(px(32.))
                    .rounded(px(8.))
                    .flex()
                    .items_center()
                    .when(highlighted, |d| d.bg(content(0.1)))
                    .when(!highlighted, |d| d.hover(|s| s.bg(content(0.06))))
                    .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                        if *hovered {
                            this.highlighted = ix;
                            cx.notify();
                        }
                    }))
                    .child(
                        div()
                            .id(("quick-model-option", ix))
                            .role(Role::ListBoxOption)
                            .aria_label(entry.full_name())
                            .aria_selected(current)
                            .flex_1()
                            .min_w_0()
                            .h_full()
                            .px_2()
                            .flex()
                            .items_center()
                            .gap_2()
                            .text_size(px(13.))
                            .text_color(content(1.))
                            .when(!entry.enabled, |d| d.opacity(0.35))
                            .when(entry.enabled, |d| d.cursor_pointer())
                            .when(favorites, |d| d.child(provider_icon(entry.kind.id(), 14.)))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .truncate()
                                    .child(entry.name.clone()),
                            )
                            .children(self.source_note(&entry).map(row_note))
                            .when(current, |d| {
                                d.child(icon("check-2", 14.).text_color(accent_color()))
                            })
                            .on_click(cx.listener(move |this, _, _, cx| this.pick(ix, cx))),
                    )
                    .child(
                        div()
                            .id(("quick-model-star", ix))
                            .role(Role::Button)
                            .aria_label(favorite_label(starred, &entry.full_name()))
                            .group("quick-model-star")
                            .cursor_pointer()
                            .size(px(32.))
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(
                                icon(if starred { "star-filled" } else { "star" }, 14.)
                                    .text_color(content(0.35))
                                    .group_hover("quick-model-star", |s| s.text_color(content(1.))),
                            )
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.toggle_favorite(star_kind, star_id.clone(), cx)
                            })),
                    )
                    .into_any_element(),
            );
        }
        let tabs: Vec<ModelTab> = std::iter::once(ModelTab::Favorites)
            .chain(
                Kind::ALL
                    .into_iter()
                    .filter(|kind| {
                        *kind == self.provider
                            || (!self.hidden.iter().any(|id| id == kind.id())
                                && !self.missing.contains(kind))
                    })
                    .map(ModelTab::Harness),
            )
            .collect();
        // The strip takes its room from the list, so the panel keeps its height.
        let strip = self.source_strip(source_tabs, cx);
        let list_height = if strip.is_some() {
            240. - SOURCE_STRIP_HEIGHT
        } else {
            240.
        };
        div()
            .id("quick-model-selector")
            .role(Role::Group)
            .aria_label("Model selector")
            .w_full()
            .flex()
            .flex_col()
            .capture_action(cx.listener(|this, _: &input::Up, _, cx| {
                this.step(-1, cx);
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(|this, _: &input::Down, _, cx| {
                this.step(1, cx);
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(|this, _: &input::Submit, _, cx| {
                this.pick(this.highlighted, cx);
                cx.stop_propagation();
            }))
            .capture_key_down(cx.listener(Self::source_key))
            .child(
                div()
                    .id("quick-model-providers")
                    .role(Role::TabList)
                    .aria_label("Providers")
                    .h(px(44.))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap_1()
                    .px_2()
                    .border_b_1()
                    .border_color(content(0.08))
                    .children(tabs.into_iter().map(|tab| {
                        let selected = self.tab == tab;
                        let id: SharedString = match tab {
                            ModelTab::Favorites => "quick-tab-favorites".into(),
                            ModelTab::Harness(kind) => format!("quick-tab-{}", kind.id()).into(),
                        };
                        let label = match tab {
                            ModelTab::Favorites => "Favorites",
                            ModelTab::Harness(kind) => kind.label(),
                        };
                        div()
                            .id(id.clone())
                            .role(Role::Tab)
                            .aria_label(label)
                            .aria_selected(selected)
                            .group(id.clone())
                            .cursor_pointer()
                            .flex_1()
                            .min_w_0()
                            .h(px(32.))
                            .rounded(px(8.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .when(selected, |d| d.bg(content(0.1)))
                            .when(!selected, |d| {
                                d.opacity(0.4).hover(|s| s.opacity(1.).bg(content(0.06)))
                            })
                            .child(match tab {
                                ModelTab::Favorites => {
                                    icon(if selected { "star-filled" } else { "star" }, 16.)
                                        .text_color(content(1.))
                                        .into_any_element()
                                }
                                ModelTab::Harness(kind) => {
                                    provider_icon(kind.id(), 16.).into_any_element()
                                }
                            })
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.select_tab(tab, window, cx)
                            }))
                    })),
            )
            .child(
                div()
                    .h(px(40.))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap_2()
                    .px_4()
                    .border_b_1()
                    .border_color(content(0.08))
                    .text_size(px(13.))
                    .text_color(content(1.))
                    .child(icon("search", 14.).text_color(content(0.4)))
                    .child(div().flex_1().min_w_0().child(self.search.clone())),
            )
            .children(strip)
            .child(
                div()
                    .id("quick-model-list")
                    .track_scroll(&self.list_scroll)
                    .role(Role::ListBox)
                    .aria_label("Models")
                    .h(px(list_height))
                    .flex_shrink_0()
                    .overflow_y_scroll()
                    .p_2()
                    .flex()
                    .flex_col()
                    .when_some(empty, |d, text| {
                        d.child(
                            div()
                                .px_2()
                                .py_6()
                                .flex()
                                .justify_center()
                                .text_size(px(12.))
                                .text_color(content(0.45))
                                .child(text),
                        )
                    })
                    .children(rows),
            )
            .into_any_element()
    }
}

pub(crate) enum ProjectPicked {
    Project(String),
    Mono(String),
    New,
    Remote,
}

pub(crate) struct PickerMono {
    pub id: String,
    pub name: String,
    pub mascot: String,
    pub color: u32,
}

/// ProjectPickerPopover: a search field over the projects, the current one
/// first and checked, and "New project" at the foot.
pub(crate) struct ProjectPicker {
    appearance:
        std::collections::HashMap<String, monocode_core::project_appearance::ProjectAppearance>,
    projects: Vec<String>,
    monos: Vec<PickerMono>,
    active_mono: Option<String>,
    current: String,
    active: usize,
    allow_remote: bool,
    search: Entity<input::Input>,
    _changed: Subscription,
}
impl EventEmitter<ProjectPicked> for ProjectPicker {}
impl ProjectPicker {
    pub(crate) fn new(projects: &[String], current: &str, cx: &mut Context<Self>) -> Self {
        let search = search_field("Search projects", "Search projects...", 0.35, cx);
        let changed = cx.subscribe(&search, |this, _, _: &input::Changed, cx| {
            this.active = 0;
            cx.notify();
        });
        let mut projects: Vec<String> = projects.to_vec();
        if let Some(ix) = projects.iter().position(|p| p == current) {
            let first = projects.remove(ix);
            projects.insert(0, first);
        }
        Self {
            appearance: Default::default(),
            projects,
            monos: Vec::new(),
            active_mono: None,
            current: current.into(),
            active: 0,
            allow_remote: false,
            search,
            _changed: changed,
        }
    }
    pub(crate) fn search_focus(&self, cx: &gpui::App) -> FocusHandle {
        self.search.focus_handle(cx)
    }
    pub(crate) fn allow_remote(mut self) -> Self {
        self.allow_remote = true;
        self
    }
    pub(crate) fn appearance(
        mut self,
        appearance: std::collections::HashMap<
            String,
            monocode_core::project_appearance::ProjectAppearance,
        >,
    ) -> Self {
        self.appearance = appearance;
        self
    }
    pub(crate) fn monos(
        mut self,
        monos: Vec<PickerMono>,
        active: Option<String>,
        cx: &mut Context<Self>,
    ) -> Self {
        self.active_mono = active.filter(|id| monos.iter().any(|mono| &mono.id == id));
        if !monos.is_empty() {
            self.search.update(cx, |search, cx| {
                search.set_placeholder("Search monos and projects...", cx)
            });
        }
        self.monos = monos;
        self
    }
    fn matching_monos(&self, cx: &gpui::App) -> Vec<&PickerMono> {
        let query = self.search.read(cx).content.trim().to_lowercase();
        if query.is_empty() {
            return self.monos.iter().collect();
        }
        let words: Vec<&str> = query.split_whitespace().collect();
        let mut ranked: Vec<(u8, &PickerMono)> = self
            .monos
            .iter()
            .filter_map(|mono| {
                let name = mono.name.to_lowercase();
                name_match_rank(&name, &query, &words).map(|rank| (rank, mono))
            })
            .collect();
        ranked.sort_by_key(|(rank, _)| *rank);
        ranked.into_iter().map(|(_, mono)| mono).collect()
    }
    fn label(&self, path: &str) -> String {
        self.appearance.get(path).map_or_else(
            || {
                if path == "~" {
                    "Chats".into()
                } else {
                    project_name(path)
                }
            },
            |a| a.label(path),
        )
    }
    fn matches(&self, cx: &gpui::App) -> Vec<String> {
        let query = self.search.read(cx).content.as_str();
        self.matches_for_query(query, home_dir().as_deref())
    }
    fn matches_for_query(&self, query: &str, home: Option<&str>) -> Vec<String> {
        let query = query.trim().to_lowercase();
        if query.is_empty() {
            return self.projects.clone();
        }
        let words: Vec<&str> = query.split_whitespace().collect();
        // Match against each project's displayed name (and folder basename if
        // renamed) first so parent folders like `~/Desktop` never flood results
        // or bury direct name matches.
        let mut by_name: Vec<(u8, &String)> = self
            .projects
            .iter()
            .filter_map(|path| {
                let label = self.label(path).to_lowercase();
                if let Some(rank) = name_match_rank(&label, &query, &words) {
                    return Some((rank, path));
                }
                if path != "~" {
                    let basename = project_name(path).to_lowercase();
                    if basename != label
                        && let Some(rank) = name_match_rank(&basename, &query, &words)
                    {
                        return Some((rank + 5, path));
                    }
                }
                None
            })
            .collect();
        if !by_name.is_empty() {
            by_name.sort_by_key(|(rank, _)| *rank);
            return by_name.into_iter().map(|(_, path)| path.clone()).collect();
        }
        // Only fall back to parent paths when nothing matches by project name
        // (e.g., filtering by parent folder, remote host, or `folder/project`).
        let explicit_abs = query.starts_with('/')
            || query.starts_with('\\')
            || (query
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphabetic)
                && query
                    .as_bytes()
                    .get(1..3)
                    .is_some_and(|s| s == b":\\" || s == b":/"));
        self.projects
            .iter()
            .filter(|path| {
                let label = self.label(path);
                let displayed = collapse_home(path, home);
                let haystack = if explicit_abs {
                    format!("{label}\n{displayed}\n{path}").to_lowercase()
                } else {
                    format!("{label}\n{displayed}").to_lowercase()
                };
                words.iter().all(|word| haystack.contains(word))
            })
            .cloned()
            .collect()
    }
    fn step(&mut self, direction: isize, cx: &mut Context<Self>) {
        let count = self.matching_monos(cx).len() + self.matches(cx).len();
        if count > 0 {
            self.active = (self.active as isize + direction).clamp(0, count as isize - 1) as usize;
            cx.notify();
        }
    }
    fn pick(&mut self, ix: usize, cx: &mut Context<Self>) {
        let monos = self.matching_monos(cx);
        if let Some(mono) = monos.get(ix) {
            cx.emit(ProjectPicked::Mono(mono.id.clone()));
        } else if let Some(path) = self
            .matches(cx)
            .into_iter()
            .nth(ix.saturating_sub(monos.len()))
        {
            cx.emit(ProjectPicked::Project(path));
        }
    }
}
/// Rank a non-empty, trimmed, lowercased query against a lowercased name.
/// Lower ranks sort first: exact > prefix > word-start > substring > all words.
fn name_match_rank(name: &str, query: &str, words: &[&str]) -> Option<u8> {
    if name == query {
        Some(0)
    } else if name.starts_with(query) {
        Some(1)
    } else if name.match_indices(query).any(|(ix, _)| {
        ix > 0
            && name[..ix]
                .chars()
                .next_back()
                .is_some_and(|c| !c.is_alphanumeric())
    }) {
        Some(2)
    } else if name.contains(query) {
        Some(3)
    } else if words.len() > 1 && words.iter().all(|word| name.contains(word)) {
        Some(4)
    } else {
        None
    }
}
fn collapse_home(path: &str, home: Option<&str>) -> String {
    let Some(home) = home
        .map(|h| h.trim_end_matches(['/', '\\']))
        .filter(|h| !h.is_empty())
    else {
        return path.to_owned();
    };
    if let Some(rest) = path.strip_prefix(home)
        && (rest.is_empty() || rest.starts_with('/') || rest.starts_with('\\'))
    {
        return format!("~{rest}");
    }
    path.to_owned()
}
fn home_dir() -> Option<String> {
    std::env::var("HOME")
        .ok()
        .filter(|h| !h.is_empty())
        .or_else(|| std::env::var("USERPROFILE").ok().filter(|h| !h.is_empty()))
}
/// `prettyParent`: the folder holding a project, with the home folder as `~`.
pub(crate) fn pretty_parent(path: &str) -> String {
    let parent = std::path::Path::new(path)
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    collapse_home(&parent, home_dir().as_deref())
}
impl Render for ProjectPicker {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let matches = self.matches(cx);
        let focused = self.search.focus_handle(cx).is_focused(window);
        let matching_monos = self.matching_monos(cx);
        let mono_count = matching_monos.len();
        let mut rows: Vec<AnyElement> = matching_monos
            .into_iter()
            .enumerate()
            .map(|(ix, mono)| {
                let active = self.active == ix;
                let current = self.active_mono.as_ref() == Some(&mono.id);
                div()
                    .id(("project-picker-mono", ix))
                    .debug_selector({
                        let id = mono.id.clone();
                        move || format!("project-picker-mono-{id}")
                    })
                    .role(Role::ListBoxOption)
                    .aria_label(format!("{}, Mono", mono.name))
                    .aria_selected(current)
                    .cursor_pointer()
                    .flex_shrink_0()
                    .h(px(36.))
                    .px(px(10.))
                    .gap(px(10.))
                    .rounded(px(8.))
                    .flex()
                    .items_center()
                    .text_color(content(if active { 1. } else { 0.75 }))
                    .when(active, |d| d.bg(content(0.1)))
                    .when(!active, |d| {
                        d.hover(|s| s.bg(content(0.05)).text_color(content(1.)))
                    })
                    .child(
                        div()
                            .size(px(16.))
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(if current {
                                icon("check-2", 14.)
                                    .text_color(content(1.))
                                    .into_any_element()
                            } else {
                                crate::monos::avatar::avatar(
                                    &mono.mascot,
                                    mono.color,
                                    "idle",
                                    16.,
                                    true,
                                )
                            }),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(px(13.))
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .child(mono.name.clone()),
                    )
                    .child(
                        div()
                            .flex_shrink_0()
                            .text_size(px(11.))
                            .text_color(content(0.4))
                            .child("Mono"),
                    )
                    .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                        if *hovered {
                            this.active = ix;
                            cx.notify();
                        }
                    }))
                    .on_click(cx.listener(move |this, _, _, cx| this.pick(ix, cx)))
                    .into_any_element()
            })
            .collect();
        rows.extend(matches.into_iter().enumerate().map(|(project_ix, path)| {
            let ix = mono_count + project_ix;
            let active = self.active == ix;
            let current = self.active_mono.is_none() && path == self.current;
            div()
                .id(("project-option", ix))
                .debug_selector(move || format!("project-picker-project-{project_ix}"))
                .role(Role::ListBoxOption)
                .aria_label(self.label(&path))
                .aria_description(path.clone())
                .aria_selected(current)
                .cursor_pointer()
                .flex_shrink_0()
                .h(px(36.))
                .px(px(10.))
                .gap(px(10.))
                .rounded(px(8.))
                .flex()
                .items_center()
                .text_color(content(if active { 1. } else { 0.75 }))
                .when(active, |d| d.bg(content(0.1)))
                .when(!active, |d| {
                    d.hover(|s| s.bg(content(0.05)).text_color(content(1.)))
                })
                .child(
                    div()
                        .size(px(16.))
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(if current {
                            icon("check-2", 14.)
                                .text_color(content(1.))
                                .into_any_element()
                        } else {
                            if path.starts_with("remote://") {
                                icon("globe", 14.)
                                    .text_color(content(0.6))
                                    .into_any_element()
                            } else {
                                crate::project_settings::project_icon(
                                    &self.appearance.get(&path).cloned().unwrap_or_default(),
                                    &path,
                                    14.,
                                )
                            }
                        }),
                )
                .child(
                    div()
                        .min_w_0()
                        .flex_shrink_0()
                        .max_w(px(286. - 12. - 20. - 36.))
                        .truncate()
                        .text_size(px(13.))
                        .font_weight(gpui::FontWeight::MEDIUM)
                        .child(self.label(&path)),
                )
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .max_w(px(112.))
                        .truncate()
                        .font_family("Menlo")
                        .text_size(px(11.))
                        .text_color(content(0.4))
                        .child(pretty_parent(&path)),
                )
                .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                    if *hovered {
                        this.active = ix;
                        cx.notify();
                    }
                }))
                .on_click(cx.listener(move |this, _, _, cx| this.pick(ix, cx)))
                .into_any()
        }));
        let empty = rows.is_empty();
        div()
            .id("project-picker")
            .debug_selector(|| "project-picker".into())
            .role(Role::Dialog)
            .aria_label("Project picker")
            .size_full()
            .min_h_0()
            .flex()
            .flex_col()
            .overflow_hidden()
            .capture_action(cx.listener(|this, _: &input::Up, _, cx| {
                this.step(-1, cx);
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(|this, _: &input::Down, _, cx| {
                this.step(1, cx);
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(|this, _: &input::Submit, _, cx| {
                this.pick(this.active, cx);
                cx.stop_propagation();
            }))
            .child(
                div()
                    .h(px(44.))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(px(10.))
                    .px_3()
                    .border_b_1()
                    .border_color(content(0.07))
                    .text_color(content(1.))
                    .child(icon("search", 16.).text_color(content(if focused {
                        0.7
                    } else {
                        0.45
                    })))
                    .child(div().flex_1().min_w_0().child(self.search.clone())),
            )
            .child(
                div()
                    .id("project-list")
                    .role(Role::ListBox)
                    .aria_label(if self.monos.is_empty() {
                        "Projects"
                    } else {
                        "Monos and projects"
                    })
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .p(px(6.))
                    .flex()
                    .flex_col()
                    .when(empty, |d| {
                        d.child(
                            div()
                                .px(px(10.))
                                .py(px(20.))
                                .flex()
                                .justify_center()
                                .text_size(px(12.))
                                .text_color(content(0.45))
                                .child(if self.monos.is_empty() {
                                    "No projects found"
                                } else {
                                    "No monos or projects found"
                                }),
                        )
                    })
                    .children(rows),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .border_t_1()
                    .border_color(content(0.07))
                    .p(px(6.))
                    .child(
                        div()
                            .id("project-new")
                            .role(Role::Button)
                            .aria_label("New project")
                            .group("project-new")
                            .cursor_pointer()
                            .h(px(36.))
                            .px(px(10.))
                            .gap(px(10.))
                            .rounded(px(8.))
                            .flex()
                            .items_center()
                            .text_size(px(13.))
                            .text_color(content(0.75))
                            .hover(|s| s.bg(content(0.08)).text_color(content(1.)))
                            .child(
                                icon("plus", 16.)
                                    .text_color(content(0.75))
                                    .group_hover("project-new", |s| s.text_color(content(1.))),
                            )
                            .child("New project")
                            .on_click(cx.listener(|_, _, _, cx| cx.emit(ProjectPicked::New))),
                    )
                    .when(self.allow_remote, |d| {
                        d.child(
                            div()
                                .id("project-remote")
                                .role(Role::Button)
                                .aria_label("Open folder on a machine")
                                .cursor_pointer()
                                .h(px(36.))
                                .px(px(10.))
                                .gap(px(10.))
                                .rounded(px(8.))
                                .flex()
                                .items_center()
                                .text_size(px(13.))
                                .text_color(content(0.75))
                                .hover(|s| s.bg(content(0.08)).text_color(content(1.)))
                                .child(icon("globe", 16.).text_color(content(0.75)))
                                .child("Open folder on a machine…")
                                .on_click(
                                    cx.listener(|_, _, _, cx| cx.emit(ProjectPicked::Remote)),
                                ),
                        )
                    }),
            )
    }
}

#[cfg(test)]
mod project_picker_tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::rc::Rc;

    const HOME: &str = "/Users/egeayyildiz";

    fn projects(names: &[&str]) -> Vec<String> {
        names
            .iter()
            .map(|name| {
                if name.starts_with('/') || name.starts_with("remote://") || *name == "~" {
                    (*name).to_owned()
                } else {
                    format!("{HOME}/Desktop/personal-projects/{name}")
                }
            })
            .collect()
    }

    #[gpui::test]
    fn search_prefers_project_name_over_parent_folders(cx: &mut gpui::TestAppContext) {
        let expected = format!("{HOME}/Desktop/personal-projects/design-tools");
        let picked: Rc<RefCell<Vec<String>>> = Rc::default();
        let (picker, _sub) = cx.update(|cx| {
            let list = projects(&[
                "trade-station",
                "monocode",
                "Search",
                "egeasirlik-web",
                "what-the-port",
                "design-tools",
                "rapsodo-research",
                "~",
            ]);
            let current = list[0].clone();
            let picker = cx.new(|cx| ProjectPicker::new(&list, &current, cx));
            let sink = picked.clone();
            let sub = cx.subscribe(&picker, move |_, event: &ProjectPicked, _| {
                if let ProjectPicked::Project(path) = event {
                    sink.borrow_mut().push(path.clone());
                }
            });

            assert_eq!(
                picker.read(cx).matches_for_query("des", Some(HOME)),
                vec![expected.clone()]
            );
            assert_eq!(
                picker.read(cx).matches_for_query("  DES  ", Some(HOME)),
                vec![expected.clone()]
            );
            assert_eq!(picker.read(cx).matches_for_query("   ", Some(HOME)), list);

            picker.update(cx, |picker, cx| {
                picker.step(3, cx);
                assert_eq!(picker.active, 3);
                picker
                    .search
                    .update(cx, |search, cx| search.set_text("des".into(), cx));
            });
            (picker, sub)
        });
        cx.update(|cx| {
            picker.update(cx, |picker, cx| {
                assert_eq!(picker.active, 0);
                picker.pick(picker.active, cx);
            });
        });
        assert_eq!(*picked.borrow(), vec![expected]);
    }

    #[gpui::test]
    fn search_ranks_name_matches_and_preserves_recency_ties(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| {
            let list = projects(&[
                "trade-station",
                "rapsodo-research",
                "my-search-app",
                "search-ui",
                "search-api",
                "Search",
                "design-tools",
            ]);
            let current = list[0].clone();
            let picker = cx.new(|cx| ProjectPicker::new(&list, &current, cx));

            let labels = |query: &str| -> Vec<String> {
                picker
                    .read(cx)
                    .matches_for_query(query, Some(HOME))
                    .into_iter()
                    .map(|p| project_name(&p))
                    .collect()
            };

            // Exact > prefix (preserving recency order) > word-start > substring.
            assert_eq!(
                labels("search"),
                vec![
                    "Search",
                    "search-ui",
                    "search-api",
                    "my-search-app",
                    "rapsodo-research"
                ]
            );
            // Prefix matches preserve input/recency order on ties.
            assert_eq!(
                labels("sea"),
                vec![
                    "search-ui",
                    "search-api",
                    "Search",
                    "my-search-app",
                    "rapsodo-research"
                ]
            );
            // Multi-word queries match across hyphenated names.
            assert_eq!(labels("design tools"), vec!["design-tools"]);
            assert_eq!(labels("rapsodo res"), vec!["rapsodo-research"]);
        });
    }

    #[gpui::test]
    fn search_matches_custom_labels_before_folder_basenames(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| {
            let renamed = format!("{HOME}/Desktop/personal-projects/core-app");
            let exact = format!("{HOME}/Desktop/personal-projects/core-app-v2");
            let list = vec![renamed.clone(), exact.clone()];
            let mut appearance = HashMap::new();
            appearance.insert(
                renamed.clone(),
                monocode_core::project_appearance::ProjectAppearance {
                    name: "Dashboard".into(),
                    ..Default::default()
                },
            );
            let picker =
                cx.new(|cx| ProjectPicker::new(&list, &renamed, cx).appearance(appearance));

            assert_eq!(
                picker.read(cx).matches_for_query("dash", Some(HOME)),
                vec![renamed.clone()]
            );
            // Searching by folder name still finds a renamed project, while a
            // project whose visible label matches ranks ahead of it.
            assert_eq!(
                picker.read(cx).matches_for_query("core-app", Some(HOME)),
                vec![exact, renamed]
            );
        });
    }

    #[gpui::test]
    fn search_falls_back_to_visible_path_only_when_no_name_matches(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| {
            let list = projects(&[
                "trade-station",
                "monocode",
                "/Users/egeayyildiz/work/client-a/app",
                "/Users/egeayyildiz/work/client-b/app",
                "remote://prod-box/srv/api",
                "~",
            ]);
            let current = list[0].clone();
            let picker = cx.new(|cx| ProjectPicker::new(&list, &current, cx));

            // Parent folder search works when no project name matches, excluding Chats (`~`).
            assert_eq!(
                picker.read(cx).matches_for_query("personal", Some(HOME)),
                projects(&["trade-station", "monocode"])
            );
            // Disambiguating duplicate project names by parent directory.
            assert_eq!(
                picker
                    .read(cx)
                    .matches_for_query("app client-b", Some(HOME)),
                vec![format!("{HOME}/work/client-b/app")]
            );
            assert_eq!(
                picker
                    .read(cx)
                    .matches_for_query("client-a/app", Some(HOME)),
                vec![format!("{HOME}/work/client-a/app")]
            );
            // Remote host fallback.
            assert_eq!(
                picker.read(cx).matches_for_query("prod-box", Some(HOME)),
                vec!["remote://prod-box/srv/api".to_owned()]
            );
            // Hidden $HOME segments do not spuriously match regular queries.
            assert!(
                picker
                    .read(cx)
                    .matches_for_query("egeayyildiz", Some(HOME))
                    .is_empty()
            );
            assert!(
                picker
                    .read(cx)
                    .matches_for_query("users", Some(HOME))
                    .is_empty()
            );
            // Explicit pasted absolute paths still match.
            assert_eq!(
                picker.read(cx).matches_for_query(
                    "/Users/egeayyildiz/Desktop/personal-projects/mono",
                    Some(HOME)
                ),
                projects(&["monocode"])
            );
        });
    }

    #[gpui::test]
    fn mono_search_ranks_name_matches(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| {
            let picker = cx.new(|cx| {
                ProjectPicker::new(&[], "", cx).monos(
                    vec![
                        PickerMono {
                            id: "m1".into(),
                            name: "Research Bot".into(),
                            mascot: "cat".into(),
                            color: 0,
                        },
                        PickerMono {
                            id: "m2".into(),
                            name: "Bot Helper".into(),
                            mascot: "cat".into(),
                            color: 0,
                        },
                        PickerMono {
                            id: "m3".into(),
                            name: "Bot".into(),
                            mascot: "cat".into(),
                            color: 0,
                        },
                    ],
                    None,
                    cx,
                )
            });
            picker.update(cx, |picker, cx| {
                picker
                    .search
                    .update(cx, |search, cx| search.set_text("bot".into(), cx));
            });
            let ids: Vec<&str> = picker
                .read(cx)
                .matching_monos(cx)
                .into_iter()
                .map(|m| m.id.as_str())
                .collect();
            assert_eq!(ids, vec!["m3", "m2", "m1"]);
        });
    }

    #[test]
    fn collapse_home_respects_path_boundaries() {
        assert_eq!(collapse_home("/Users/ege", Some("/Users/ege")), "~");
        assert_eq!(
            collapse_home("/Users/ege/Desktop/app", Some("/Users/ege/")),
            "~/Desktop/app"
        );
        assert_eq!(
            collapse_home("/Users/ege2/Desktop/app", Some("/Users/ege")),
            "/Users/ege2/Desktop/app"
        );
    }
}
