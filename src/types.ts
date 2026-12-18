export interface Env {
  DB: D1Database;
  LOGIN_LIMIT: RateLimit;
  BASIC_LIMIT: RateLimit;
  AI?: Ai;
  REFRESH: Workflow<{ feedId: number }>;
  ADMIN_USERNAME?: string;
  ADMIN_PASSWORD?: string;
  ALLOW_PRIVATE_NETWORKS?: string;
  CLEANUP_ARCHIVE_READ_DAYS?: string;
  CLEANUP_ARCHIVE_UNREAD_DAYS?: string;
}

export interface User {
  id: number;
  username: string;
  is_admin: boolean;
  last_login_at: string | null;
  theme: string;
  language: string;
  timezone: string;
  entry_sorting_direction: string;
  entry_sorting_order: string;
  stylesheet: string;
  custom_js: string;
  external_font_hosts: string;
  google_id: string;
  openid_connect_id: string;
  entries_per_page: number;
  gesture_nav: string;
  display_mode: string;
  default_reading_speed: number;
  cjk_reading_speed: number;
  default_home_page: string;
  categories_sorting_order: string;
  media_playback_rate: number;
  block_filter_entry_rules: string;
  keep_filter_entry_rules: string;
  mark_read_on_view: number;
  mark_read_on_media_player_completion: number;
  always_open_external_links: number;
  open_external_links_in_new_tab: number;
  keyboard_shortcuts: number;
  show_reading_time: number;
  entry_swipe: number;
}
