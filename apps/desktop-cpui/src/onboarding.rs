//! Lightweight 30-second onboarding wizard state (CPUI-M2-1).
//!
//! The wizard is non-blocking: it auto-shows for new users whose project, repo or Agent seat is
//! not ready yet, never shows for veteran users (project + repo + seat already configured) or the
//! offline preview demo, and can be dismissed at any time and reopened from the sidebar.
//!
//! Only non-secret UI preferences (`dismissed`, `completed`) are persisted as JSON under
//! `$XDG_CONFIG_HOME/gteam-cpui/ui-prefs.json` (or `~/.config/gteam-cpui/ui-prefs.json`).
//! No tokens, passwords, JWTs or API keys are ever stored.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// The three onboarding steps, in order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OnboardingStep {
    SelectProject,
    BindRepo,
    EnableSeat,
}

impl OnboardingStep {
    pub fn label(self) -> &'static str {
        match self {
            OnboardingStep::SelectProject => "选项目组",
            OnboardingStep::BindRepo => "选本地仓库目录",
            OnboardingStep::EnableSeat => "开启本机 Agent 席位",
        }
    }
}

/// Small non-secret UI preferences persisted to disk.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OnboardingPrefs {
    #[serde(default)]
    pub dismissed: bool,
    #[serde(default)]
    pub completed: bool,
}

/// Resolves the UI prefs file path (`XDG_CONFIG_HOME` or `~/.config`).
pub fn prefs_path() -> Option<PathBuf> {
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME") {
        if !xdg.is_empty() {
            return Some(PathBuf::from(xdg).join("gteam-cpui").join("ui-prefs.json"));
        }
    }
    let home = std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()))?;
    Some(
        PathBuf::from(home)
            .join(".config")
            .join("gteam-cpui")
            .join("ui-prefs.json"),
    )
}

/// Loads preferences from disk, ignoring any IO/parse error (headless/sandbox environments).
pub fn load_prefs() -> OnboardingPrefs {
    match prefs_path() {
        Some(path) => OnboardingPrefs::load_from_path(&path),
        None => OnboardingPrefs::default(),
    }
}

/// Persists preferences to disk, ignoring any IO error.
pub fn save_prefs(prefs: &OnboardingPrefs) {
    if let Some(path) = prefs_path() {
        let _ = prefs.save_to_path(&path);
    }
}

impl OnboardingPrefs {
    /// Loads prefs from `path`; missing/corrupt files yield defaults.
    pub fn load_from_path(path: &Path) -> Self {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|text| serde_json::from_str::<OnboardingPrefs>(&text).ok())
            .unwrap_or_default()
    }

    /// Writes prefs to `path`, creating parent directories. Only non-secret booleans are written.
    pub fn save_to_path(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("创建配置目录失败：{error}"))?;
        }
        let json = serde_json::to_string_pretty(self)
            .map_err(|error| format!("序列化界面偏好失败：{error}"))?;
        std::fs::write(path, json).map_err(|error| format!("写入界面偏好失败：{error}"))
    }
}

/// Visible/dismissed/completed/step state machine for the onboarding card and chat hint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OnboardingState {
    pub visible: bool,
    pub dismissed: bool,
    pub completed: bool,
    pub hint_collapsed: bool,
    pub step: OnboardingStep,
}

impl Default for OnboardingState {
    fn default() -> Self {
        Self {
            visible: false,
            dismissed: false,
            completed: false,
            hint_collapsed: true,
            step: OnboardingStep::SelectProject,
        }
    }
}

impl OnboardingState {
    /// Loads persisted dismissal/completion flags; the card itself always starts hidden.
    pub fn load() -> Self {
        Self::from_prefs(load_prefs())
    }

    pub fn from_prefs(prefs: OnboardingPrefs) -> Self {
        Self {
            visible: false,
            dismissed: prefs.dismissed,
            completed: prefs.completed,
            hint_collapsed: true,
            step: OnboardingStep::SelectProject,
        }
    }

    /// Persists only `dismissed` and `completed` (never secrets), ignoring IO errors.
    pub fn save(&self) {
        save_prefs(&OnboardingPrefs {
            dismissed: self.dismissed,
            completed: self.completed,
        });
    }

    /// Whether the wizard should auto-show for the current readiness state.
    ///
    /// Never auto-shows for the offline demo, for dismissed/completed users, or for veteran
    /// users who already have a project, bound repo and enabled Agent seat.
    pub fn should_auto_show(
        has_project: bool,
        has_repo: bool,
        has_seat: bool,
        offline_demo: bool,
    ) -> bool {
        !offline_demo && !(has_project && has_repo && has_seat)
    }

    fn first_incomplete_step(has_project: bool, has_repo: bool, has_seat: bool) -> OnboardingStep {
        if !has_project {
            OnboardingStep::SelectProject
        } else if !has_repo {
            OnboardingStep::BindRepo
        } else if !has_seat {
            OnboardingStep::EnableSeat
        } else {
            OnboardingStep::EnableSeat
        }
    }

    /// Synchronizes auto-show state with the current readiness status.
    ///
    /// A dismissed/completed wizard stays hidden; an already-visible wizard is left alone so
    /// completed steps do not abruptly close the card mid-flow. The offline demo always hides it.
    pub fn sync_with_status(
        &mut self,
        has_project: bool,
        has_repo: bool,
        has_seat: bool,
        offline_demo: bool,
    ) {
        if offline_demo || self.dismissed || self.completed {
            self.visible = false;
            return;
        }
        if self.visible {
            return;
        }
        if Self::should_auto_show(has_project, has_repo, has_seat, offline_demo) {
            self.visible = true;
            self.step = Self::first_incomplete_step(has_project, has_repo, has_seat);
        }
    }

    /// Opens the wizard manually (e.g. from the sidebar "引导向导" button), clearing dismissal.
    pub fn open(&mut self, has_project: bool, has_repo: bool, has_seat: bool) {
        self.visible = true;
        self.dismissed = false;
        self.step = Self::first_incomplete_step(has_project, has_repo, has_seat);
    }

    /// Dismisses the wizard; it will not auto-show again until manually reopened.
    pub fn dismiss(&mut self) {
        self.visible = false;
        self.dismissed = true;
    }

    /// Marks onboarding as completed and hides the card/hint.
    pub fn complete(&mut self) {
        self.visible = false;
        self.completed = true;
    }

    /// Advances to the next step (clamped at the last step).
    pub fn next(&mut self) {
        self.step = match self.step {
            OnboardingStep::SelectProject => OnboardingStep::BindRepo,
            OnboardingStep::BindRepo => OnboardingStep::EnableSeat,
            OnboardingStep::EnableSeat => OnboardingStep::EnableSeat,
        };
    }

    /// Goes back to the previous step (clamped at the first step).
    pub fn prev(&mut self) {
        self.step = match self.step {
            OnboardingStep::SelectProject => OnboardingStep::SelectProject,
            OnboardingStep::BindRepo => OnboardingStep::SelectProject,
            OnboardingStep::EnableSeat => OnboardingStep::BindRepo,
        };
    }

    /// 1-based step index in `1..=3`.
    pub fn step_index(&self) -> usize {
        match self.step {
            OnboardingStep::SelectProject => 1,
            OnboardingStep::BindRepo => 2,
            OnboardingStep::EnableSeat => 3,
        }
    }

    /// Whether the single collapsible light hint bar should be shown at the top of chat.
    pub fn hint_visible(&self, needs_repo: bool, needs_seat: bool) -> bool {
        !self.visible && self.dismissed && !self.completed && (needs_repo || needs_seat)
    }

    /// Toggles the collapsed/expanded state of the chat hint bar.
    pub fn toggle_hint(&mut self) {
        self.hint_collapsed = !self.hint_collapsed;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_prefs_path(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "gteam-cpui-onboarding-{tag}-{}-{nanos}/ui-prefs.json",
            std::process::id()
        ))
    }

    #[test]
    fn auto_show_rules_skip_veterans_and_offline_demo() {
        assert!(OnboardingState::should_auto_show(false, false, false, false));
        assert!(OnboardingState::should_auto_show(true, false, false, false));
        assert!(OnboardingState::should_auto_show(true, true, false, false));
        assert!(OnboardingState::should_auto_show(true, false, true, false));
        assert!(!OnboardingState::should_auto_show(true, true, true, false));
        assert!(!OnboardingState::should_auto_show(false, false, false, true));
        assert!(!OnboardingState::should_auto_show(true, true, true, true));
    }

    #[test]
    fn sync_auto_shows_new_users_and_never_blocks_veterans() {
        let mut new_user = OnboardingState::default();
        new_user.sync_with_status(false, false, false, false);
        assert!(new_user.visible);
        assert_eq!(new_user.step, OnboardingStep::SelectProject);
        assert_eq!(new_user.step_index(), 1);

        let mut project_done = OnboardingState::default();
        project_done.sync_with_status(true, false, false, false);
        assert!(project_done.visible);
        assert_eq!(project_done.step, OnboardingStep::BindRepo);

        let mut repo_done = OnboardingState::default();
        repo_done.sync_with_status(true, true, false, false);
        assert!(repo_done.visible);
        assert_eq!(repo_done.step, OnboardingStep::EnableSeat);

        let mut veteran = OnboardingState::default();
        veteran.sync_with_status(true, true, true, false);
        assert!(!veteran.visible);
        // Repeated sync never blocks the veteran.
        veteran.sync_with_status(true, true, true, false);
        assert!(!veteran.visible);

        let mut offline = OnboardingState::default();
        offline.sync_with_status(false, false, false, true);
        assert!(!offline.visible);
    }

    #[test]
    fn step_navigation_clamps_and_tracks_index() {
        let mut state = OnboardingState::default();
        assert_eq!(state.step, OnboardingStep::SelectProject);
        assert_eq!(state.step_index(), 1);
        state.prev();
        assert_eq!(state.step, OnboardingStep::SelectProject);

        state.next();
        assert_eq!(state.step, OnboardingStep::BindRepo);
        assert_eq!(state.step_index(), 2);
        state.next();
        assert_eq!(state.step, OnboardingStep::EnableSeat);
        assert_eq!(state.step_index(), 3);
        state.next();
        assert_eq!(state.step, OnboardingStep::EnableSeat);
        state.prev();
        assert_eq!(state.step, OnboardingStep::BindRepo);
        state.prev();
        assert_eq!(state.step, OnboardingStep::SelectProject);
    }

    #[test]
    fn dismissed_state_persists_and_stays_hidden_until_reopened() {
        let path = temp_prefs_path("dismiss");
        let mut state = OnboardingState::default();
        state.sync_with_status(true, false, false, false);
        assert!(state.visible);
        state.dismiss();
        assert!(!state.visible);
        assert!(state.dismissed);

        OnboardingPrefs {
            dismissed: state.dismissed,
            completed: state.completed,
        }
        .save_to_path(&path)
        .unwrap();
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(raw.contains("\"dismissed\": true"));
        assert!(!raw.contains("token"));
        assert!(!raw.contains("eyJ"));

        let mut reloaded = OnboardingState::from_prefs(OnboardingPrefs::load_from_path(&path));
        reloaded.sync_with_status(true, false, false, false);
        assert!(!reloaded.visible);

        reloaded.open(true, false, false);
        assert!(reloaded.visible);
        assert!(!reloaded.dismissed);
        assert_eq!(reloaded.step, OnboardingStep::BindRepo);

        reloaded.sync_with_status(true, false, false, true);
        assert!(!reloaded.visible);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn completed_state_persists_and_hides_auto_show() {
        let path = temp_prefs_path("complete");
        let mut state = OnboardingState::default();
        state.completed = false;
        state.complete();
        assert!(state.completed);
        assert!(!state.visible);

        OnboardingPrefs {
            dismissed: state.dismissed,
            completed: state.completed,
        }
        .save_to_path(&path)
        .unwrap();
        let reloaded = OnboardingState::from_prefs(OnboardingPrefs::load_from_path(&path));
        assert!(reloaded.completed);
        let mut reloaded = reloaded;
        reloaded.sync_with_status(false, false, false, false);
        assert!(!reloaded.visible);
        assert!(!reloaded.hint_visible(true, true));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn hint_bar_is_collapsible_and_only_shows_after_dismissal() {
        let mut state = OnboardingState::default();
        state.sync_with_status(true, false, false, false);
        assert!(state.visible);
        assert!(!state.hint_visible(true, true));

        state.dismiss();
        // While a card was dismissed with missing setup, show the light hint bar.
        assert!(state.hint_visible(true, false));
        assert!(state.hint_visible(false, true));
        assert!(!state.hint_visible(false, false));
        assert!(state.hint_collapsed);

        state.toggle_hint();
        assert!(!state.hint_collapsed);
        state.toggle_hint();
        assert!(state.hint_collapsed);

        // Reopening the wizard hides the hint bar.
        state.open(true, false, false);
        assert!(!state.hint_visible(true, true));

        // Completing hides the hint bar permanently.
        state.dismiss();
        state.complete();
        assert!(!state.hint_visible(true, true));
    }
}
