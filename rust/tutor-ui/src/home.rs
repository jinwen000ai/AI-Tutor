use crate::{companion_activity::ACTIVITIES, i18n::t, robot_companion::RobotCompanion, view::icon};
use serde_json::Value;
use yew::prelude::*;

/// Layered lagoon backdrop shared by the home and voice stages. Purely
/// decorative: it carries no data and is hidden from assistive technology.
pub fn ocean_scene() -> Html {
    html! {
        <div class="ocean-scene" aria-hidden="true">
            <i class="sea-sun"/>
            <i class="sea-rays"/>
            <svg class="sea-dunes" viewBox="0 0 1440 400" preserveAspectRatio="none">
                <path class="dune-far" d="M0 196c140-46 262-58 392-30s208 66 352 52 236-84 404-82 222 40 292 58V400H0z"/>
                <path class="dune-near" d="M0 290c118-34 236-40 356-18s216 50 366 40 252-70 410-62 206 36 308 54V400H0z"/>
            </svg>
            <svg class="sea-whale" viewBox="0 0 220 90"><path d="M12 52c18-24 58-38 104-34 34 3 58 16 74 30l18-16c4-3 9 0 8 5l-6 22 10 18c2 5-3 8-7 5l-20-12c-22 14-56 22-92 18-38-4-70-16-89-36z M58 40a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7z"/></svg>
            <svg class="sea-kelp kelp-left" viewBox="0 0 160 420" preserveAspectRatio="xMinYMax meet">
                <path class="kelp-back" d="M38 420c-10-70 26-112 14-176-9-48-38-70-26-128 6-30 26-52 32-104 14 40 10 74 2 104-12 46 18 76 24 126 8 64-26 104-16 178z"/>
                <path class="kelp-front" d="M92 420c-16-58 18-98 6-150-8-36-30-56-20-100 6-26 22-42 26-82 16 34 14 62 6 88-10 36 16 62 20 102 6 56-22 88-12 142z"/>
            </svg>
            <svg class="sea-kelp kelp-right" viewBox="0 0 160 420" preserveAspectRatio="xMaxYMax meet">
                <path class="kelp-back" d="M118 420c12-64-22-104-10-164 8-44 34-66 24-118-6-28-22-46-26-96-16 38-12 70-4 98 12 42-16 72-20 118-6 60 26 100 14 162z"/>
                <path class="kelp-front" d="M64 420c14-50-14-84-4-130 8-34 26-52 18-90-4-24-18-38-20-74-14 30-14 56-6 80 10 32-14 58-16 94-4 50 20 78 10 120z"/>
            </svg>
            <span class="sea-bubbles"><i/><i/><i/><i/><i/><i/><i/><i/></span>
            <i class="sea-halo"/>
            <i class="sea-sand"/>
        </div>
    }
}

#[derive(Properties, PartialEq)]
pub struct RobotHomeProps {
    pub ptz: Value,
    pub camera: Value,
    pub audio: Value,
    pub ui_language: String,
    pub generating: bool,
    pub has_session: bool,
    /// False while no profile is selected: `learner_name` then holds the
    /// "not selected" copy, which must not be turned into an avatar letter.
    pub has_learner: bool,
    pub learner_name: String,
    pub simulator: bool,
    pub on_chat: Callback<MouseEvent>,
    pub on_activities: Callback<MouseEvent>,
    pub on_profile: Callback<MouseEvent>,
}

#[function_component(RobotHome)]
pub fn robot_home(props: &RobotHomeProps) -> Html {
    let en = props.ui_language == "en";
    let avatar = props
        .has_learner
        .then(|| props.learner_name.trim().chars().next())
        .flatten()
        .map(|initial| html! {{initial}})
        .unwrap_or_else(|| icon("user"));
    let name = props.learner_name.trim();
    let greeting = match (props.has_learner && !name.is_empty(), en) {
        (true, true) => format!("Hi, {name}!"),
        (true, false) => format!("你好，{name}！"),
        (false, true) => "Hi there!".to_owned(),
        (false, false) => "你好呀！".to_owned(),
    };
    html! {
        <section class="robot-home" id="learning-space" aria-label={if en {"AI Tutor home"} else {"AI Tutor 首页"}}>
            <h1 class="visually-hidden">{if en {"AI Tutor companion for children"} else {"AI Tutor 儿童成长陪伴空间"}}</h1>
            <div class="home-robot-scene has-room">
                {ocean_scene()}
                <RobotCompanion ptz={props.ptz.clone()} camera={props.camera.clone()} audio={props.audio.clone()} ui_language={props.ui_language.clone()} generating={props.generating}/>
            </div>
            <div class="home-panel">
                <p class="home-kicker">{icon("tail")}<span>{if en {"Whale Bay learning space"} else {"鲸之湾 · 学习空间"}}</span></p>
                <h2 class="home-greeting">{greeting}</h2>
                <p class="home-lede">{if en {"Ask anything, share a discovery, or pick an activity to start together."} else {"想问的、新发现的，都可以告诉我；也可以选一个活动一起开始。"}}</p>
                <div class="home-primary-actions">
                    <button class="primary home-talk-button" type="button" disabled={!props.has_session} onclick={props.on_chat.clone()}><span class="home-action-icon">{icon("mic")}</span><span>{if en {"Start talking"} else {"开始对话"}}</span></button>
                    <a class="home-activities-link" href="#/activities" onclick={props.on_activities.clone()}>{icon("compass")}<span>{if en {"Choose an activity"} else {"选个活动"}}</span>{icon("arrow")}</a>
                </div>
                <button class={classes!("home-profile",(!props.has_learner).then_some("is-empty"))} type="button" onclick={props.on_profile.clone()} title={if en {"Parent center"} else {"家长中心"}}>
                    <span class="home-profile-avatar" aria-hidden="true">{avatar}</span>
                    <span class="home-profile-copy"><small>{if en {"Learner"} else {"当前孩子"}}</small><strong>{&props.learner_name}</strong></span>
                    <span class="home-profile-arrow">{if props.has_learner {icon("chevron")} else {html!{<>{t(&props.ui_language,"设置学习者")}{icon("arrow")}</>}}}</span>
                </button>
                // Without a profile nothing is remembered: say so where the
                // child's name would be, instead of a banner over the stage.
                {if props.has_learner {Html::default()} else {html!{
                    <p class="home-onboard-note"><strong>{t(&props.ui_language,"从一个匿名档案开始。")}</strong>{t(&props.ui_language,"教师选择档案后，Tutor 才会记录和召回这位学习者的进展。")}</p>
                }}}
            </div>
        </section>
    }
}

#[derive(Properties, PartialEq)]
pub struct ActivityGalleryProps {
    pub ui_language: String,
    pub disabled: bool,
    pub has_draft: bool,
    pub selected: Option<&'static str>,
    pub on_select: Callback<String>,
}

#[function_component(ActivityGallery)]
pub fn activity_gallery(props: &ActivityGalleryProps) -> Html {
    let en = props.ui_language == "en";
    let companion = crate::robot_companion::companion_name(en);
    let active_id = use_state(|| props.selected.unwrap_or(ACTIVITIES[0].id));
    let activity = ACTIVITIES
        .iter()
        .find(|activity| activity.id == *active_id)
        .unwrap_or(&ACTIVITIES[0]);
    let prompt = activity.prompt(en).to_owned();
    let start_disabled = props.disabled || props.has_draft;
    let on_start = props.on_select.clone();
    let title = if en {
        activity.title_en
    } else {
        activity.title_zh
    };
    html! {
        <section class="activity-gallery activity-page" id="activity-gallery" aria-labelledby="activity-gallery-title">
            <header class="activity-page-heading">
                <h1 id="activity-gallery-title">{if en {"Activities"} else {"活动"}}</h1>
                <p>{if en {format!("Pick one, then start it with {companion}.")} else {format!("选一个活动，再和{companion}一起开始。")}}</p>
            </header>
            {if props.has_draft {html!{<p class="activity-draft-note" role="status">{if en {"Send or clear your current draft before choosing an activity."} else {"当前有未发送的草稿，请先发送或清空，再选择活动。"}}</p>}} else {Html::default()}}
            <div class="activity-page-grid" role="group" aria-label={if en {"Choose an activity to preview"} else {"选择一个活动查看引导语"}}>
                {for ACTIVITIES.iter().map(|activity| {
                    let selected = *active_id == activity.id;
                    let title = if en { activity.title_en } else { activity.title_zh };
                    let description = if en { activity.description_en } else { activity.description_zh };
                    let choose = {
                        let active_id = active_id.clone();
                        Callback::from(move |_| active_id.set(activity.id))
                    };
                    html! {
                        <button key={activity.id} type="button" class={classes!("activity-card",selected.then_some("selected"))} data-activity={activity.id} aria-pressed={selected.to_string()} aria-controls="activity-preview" onclick={choose}>
                            <span class={classes!("activity-icon",format!("activity-{}",activity.id))}>{icon(activity.icon)}</span>
                            <span class="activity-copy"><strong>{title}</strong><small>{description}</small></span>
                            <span class="activity-choice-status">{if selected {html!{<>{icon("check")}{if en {"Selected"} else {"已选择"}}</>}} else {html!{<>{if en {"Choose"} else {"选择"}}</>}}}</span>
                        </button>
                    }
                })}
            </div>
            // One launch bar: the cards already carry each description, so the
            // bar only names the choice, offers the prompt and the start action.
            <section class="activity-preview" id="activity-preview" aria-labelledby="activity-preview-title">
                <span class={classes!("activity-preview-icon",format!("activity-{}",activity.id))} aria-hidden="true">{icon(activity.icon)}</span>
                <div class="activity-preview-copy" aria-live="polite">
                    <small>{if en {"Selected activity"} else {"当前选择"}}</small>
                    <h2 id="activity-preview-title">{title}</h2>
                    <details class="activity-prompt-details"><summary class="disclosure">{if en {"View prompt"} else {"查看引导语"}}</summary><p>{prompt.clone()}</p></details>
                </div>
                <a class="primary activity-start" href="#/voice" aria-disabled={start_disabled.to_string()} tabindex={if start_disabled {"-1"} else {"0"}}
                    onclick={on_start.reform(move |event: MouseEvent| {
                        if start_disabled {
                            event.prevent_default();
                        }
                        prompt.clone()
                    })}>
                    <span>{if en {"Start activity"} else {"开始活动"}}</span>{icon("arrow")}
                </a>
            </section>
        </section>
    }
}
