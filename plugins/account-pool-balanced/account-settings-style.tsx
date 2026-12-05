/** Shared account-card layout; colours follow the host's light/dark theme. */
export const accountSettingsCss = `
.pool-settings { --pool-control:32px; --pool-field:224px; --pool-number:112px; font-size:14px; line-height:1.5; }
.pool-settings-section { border-top:1px solid var(--border,#ddd); padding-top:16px; display:grid; gap:12px; min-width:0; }
.pool-settings-heading { margin:0; font-size:14px; line-height:20px; font-weight:600; }
.pool-settings-help { margin:0; color:var(--muted-foreground,#666); font-size:12px; line-height:18px; }
.pool-settings-field { display:grid; gap:6px; min-width:0; font-size:14px; }
.pool-settings-control { box-sizing:border-box; width:100%; min-width:0; height:var(--pool-control); border:1px solid var(--input,#ddd); border-radius:6px; background:var(--background,white); color:inherit; padding:6px 10px; font:inherit; font-size:14px; }
.pool-settings-control.pool-settings-wide { width:100%; max-width:420px; }
.pool-settings-control:focus-visible { outline:2px solid var(--ring,#888); outline-offset:2px; }
.pool-settings-control:disabled, fieldset:disabled .pool-settings-control { opacity:.5; cursor:not-allowed; }
.pool-settings-fields { display:grid; gap:12px; border:0; margin:0; padding:0; min-width:0; }
.pool-settings-inline, .pool-settings-project { display:grid; grid-template-columns:minmax(0,1fr) var(--pool-field) 36px; align-items:center; gap:6px 8px; }
.pool-settings-project { padding:8px 0; border-bottom:1px solid var(--border,#ddd); }
.pool-settings-project-name { overflow-wrap:anywhere; font-size:14px; line-height:20px; }
.pool-settings-inline > .pool-settings-control { grid-column:2; }
.pool-settings-inline > .pool-settings-help { grid-column:1/-1; }
.pool-settings-number > .pool-settings-control { width:var(--pool-number); justify-self:start; font-variant-numeric:tabular-nums; }
.pool-settings-project-add > .pool-settings-control { grid-column:2/-1; }
.pool-settings-toggle { display:flex; align-items:center; gap:8px; font-size:14px; line-height:20px; min-height:var(--pool-control); }
.pool-settings-toggle input { appearance:none; box-sizing:border-box; margin:0; width:16px; height:16px; border:1px solid var(--input,#999); border-radius:3px; background:var(--background,white); flex:none; position:relative; }
.pool-settings-toggle input:checked { background:var(--foreground,#333); border-color:var(--foreground,#333); }
.pool-settings-toggle input:checked:after { content:''; position:absolute; left:4px; top:1px; width:5px; height:9px; border:solid var(--background,white); border-width:0 2px 2px 0; transform:rotate(45deg); }
.pool-settings-toggle input:focus-visible { outline:2px solid var(--ring,#888); outline-offset:2px; }
.pool-settings-status { min-height:18px; font-size:12px; line-height:18px; color:var(--muted-foreground,#666); margin:0; }
.pool-settings-error { font-size:12px; line-height:18px; color:var(--destructive-text,#b42318); }
.pool-settings-schedule { display:grid; gap:12px; padding:12px 0; border-top:1px solid var(--border,#ddd); border-bottom:1px solid var(--border,#ddd); }
.pool-settings-days { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:4px; }
.pool-settings-days, .pool-settings-times { grid-column:2/-1; }
.pool-settings-days .pool-settings-toggle { font-size:12px; gap:4px; }
.pool-settings-times { display:grid; grid-template-columns:var(--pool-number) var(--pool-number); gap:12px; }
.pool-settings-schedule-actions { display:flex; flex-wrap:wrap; gap:8px; }
.pool-settings button:not([aria-label='Закрыть']) { box-sizing:border-box; height:var(--pool-control); min-height:var(--pool-control); width:auto; max-width:100%; white-space:nowrap; padding:6px 10px; border:1px solid var(--input,#ddd); border-radius:6px; font:inherit; font-size:12px; line-height:18px; justify-self:start; }
.pool-settings .pool-settings-remove { width:36px!important; padding:0!important; font-size:18px!important; }
.pool-settings button[aria-label='Закрыть'] { width:28px; height:28px; padding:0; border:0; background:transparent; }
.pool-settings footer, .pool-settings .pool-settings-footer { display:flex; flex-wrap:wrap; justify-content:flex-start; gap:8px; }
.pool-settings button.pool-settings-link { border-color:transparent; background:transparent; padding-inline:4px; color:var(--muted-foreground,#666); }
.pool-settings button.pool-settings-link:hover { color:var(--foreground,#222); text-decoration:underline; }
.pool-account-card { border:1px solid var(--border,#ddd); border-radius:8px; padding:12px; min-width:0; background:var(--card,var(--background,white)); }
.pool-account-card details { border-top:1px solid var(--border,#ddd); }
.pool-account-card summary { cursor:pointer; padding:10px 0; }
.pool-account-card summary span { display:inline-block; margin-inline-start:8px; font-size:12px; color:var(--muted-foreground,#666); overflow-wrap:anywhere; }
.pool-weekly-step { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto; align-items:end; gap:8px; max-width:420px; }
.pool-weekly-step .pool-settings-control { width:100%; }
.pool-browser-section { display:grid; gap:8px; min-width:0; }
.pool-browser-actions { display:flex; flex-wrap:wrap; align-items:center; gap:4px 12px; }
.pool-browser-link { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:end; gap:8px; }
.pool-browser-link .pool-settings-control { width:100%; }
/* All setting labels and controls share the same left edge at every width. */
.pool-settings-inline { grid-template-columns:minmax(0,1fr); justify-items:start; }
.pool-settings-inline > .pool-settings-control { grid-column:1; }
.pool-settings-control { width:var(--pool-field); max-width:100%; }
.pool-settings-project { grid-template-columns:minmax(0,var(--pool-field)) 36px; justify-content:start; }
.pool-settings-project-name { grid-column:1/-1; }
.pool-settings-project-add > .pool-settings-control { grid-column:1; width:calc(var(--pool-field) + 44px); }
.pool-settings-days, .pool-settings-times { grid-column:1; min-width:0; }
.pool-settings-days { display:flex; flex-wrap:wrap; gap:8px 16px; }
.pool-settings-times { display:flex; flex-wrap:wrap; gap:12px; }
.pool-settings-times .pool-settings-control { width:var(--pool-number); }
.pool-settings-times .pool-settings-field { min-width:0; }
.pool-settings-schedule-fields .pool-settings-control { width:100%; }
.pool-settings-project { grid-template-columns:minmax(0,1fr) 36px; }
.pool-settings-project > .pool-settings-control { width:100%; }
.pool-settings-inline:not(.pool-settings-number) > .pool-settings-control { width:100%; }
.pool-settings-interval { display:grid; width:100%; min-width:0; grid-template-columns:minmax(0,1fr) 96px 12px 96px 36px; align-items:center; gap:8px; }
.pool-settings-time-separator { text-align:center; }
@media(max-width:400px) {
 .pool-settings-interval { grid-template-columns:minmax(0,1fr) 12px minmax(0,1fr) 28px; gap:6px; }
 .pool-settings-interval > select { grid-column:1/-1; }
 .pool-settings-interval .pool-settings-control { padding:4px; font-size:12px; }
 .pool-settings-interval input::-webkit-calendar-picker-indicator { display:none; }
 .pool-settings-interval .pool-settings-remove { width:28px!important; }
}
@media(pointer:coarse) { .pool-settings { --pool-control:40px; } .pool-settings-control, .pool-settings-interval .pool-settings-control { font-size:16px; } }

/* Modern Web Guidance: collapsible provider overview, container queries, intrinsic size animation, content-visibility */
.pool-overview-root { container-type:inline-size; interpolate-size:allow-keywords; }
.pool-kpi-strip { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; }
@container (min-width:520px) { .pool-kpi-strip { grid-template-columns:repeat(4,minmax(0,1fr)); } }
.pool-kpi-card { background:var(--card,var(--muted,#f8f9fb)); border:1px solid var(--border,#e3e6ec); border-radius:10px; padding:10px 12px; display:grid; gap:2px; min-width:0; }
.pool-kpi-card-button { cursor:pointer; transition:background-color 140ms ease,border-color 140ms ease; }
.pool-kpi-card-button:hover { background:var(--accent,color-mix(in srgb,var(--foreground,#111) 6%,transparent)); border-color:var(--destructive,#dc2626); }
.pool-kpi-card-button:focus-visible { outline:2px solid var(--ring,#888); outline-offset:2px; }
.pool-kpi-label { font-size:11px; line-height:15px; color:var(--muted-foreground,#666); }
.pool-kpi-val { font-size:18px; line-height:22px; font-weight:650; letter-spacing:-0.02em; font-variant-numeric:tabular-nums; display:flex; align-items:baseline; gap:6px; min-width:0; }
.pool-kpi-sub { font-size:11px; font-weight:450; color:var(--muted-foreground,#666); min-width:0; }
.pool-providers-toolbar { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; }
.pool-providers-list { display:grid; gap:8px; }
.pool-provider-card { container-type:inline-size; border:1px solid var(--border,#e3e6ec); border-radius:10px; background:var(--background,transparent); overflow:clip; transition:border-color 150ms ease; }
.pool-provider-card.pool-provider-empty { opacity:.76; }
.pool-provider-card.pool-provider-deferred { content-visibility:auto; contain-intrinsic-size:auto 64px; }
.pool-provider-head { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:8px; padding:4px 10px 4px 4px; background:var(--card,color-mix(in srgb,var(--muted,#f4f4f5) 45%,transparent)); }
@container (max-width:460px) { .pool-provider-head { grid-template-columns:minmax(0,1fr); padding:6px 8px; } .pool-provider-actions { padding-left:24px; } }
.pool-provider-heading { margin:0; min-width:0; }
.pool-provider-trigger { appearance:none; border:0; background:transparent; color:inherit; width:100%; text-align:left; padding:7px 8px; border-radius:7px; cursor:pointer; display:grid; grid-template-columns:16px minmax(0,1fr); align-items:center; gap:8px; font:inherit; transition:background-color 120ms ease; }
.pool-provider-trigger:hover { background:var(--accent,color-mix(in srgb,var(--foreground,#111) 6%,transparent)); }
.pool-provider-trigger:focus-visible { outline:2px solid var(--ring,#888); outline-offset:-2px; }
.pool-provider-summary { display:flex; flex-wrap:wrap; align-items:center; gap:6px 12px; min-width:0; }
.pool-provider-title { display:inline-flex; align-items:center; gap:7px; min-width:128px; font-size:13.5px; }
.pool-provider-stats { display:flex; flex-wrap:wrap; align-items:center; gap:6px; font-variant-numeric:tabular-nums; }
.pool-provider-actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
.pool-pill { display:inline-flex; align-items:center; gap:5px; font-size:11.5px; line-height:1.25; padding:3px 8px; border-radius:999px; border:1px solid var(--border,#ddd); background:var(--background,transparent); color:var(--foreground,inherit); white-space:nowrap; }
.pool-pill-ok { background:color-mix(in srgb,var(--success,#16a34a) 14%,transparent); color:var(--success-text,var(--success,#15803d)); border-color:transparent; font-weight:550; }
.pool-pill-warn { background:color-mix(in srgb,var(--warning,#d97706) 16%,transparent); color:var(--warning-text,var(--warning,#b45309)); border-color:transparent; font-weight:550; }
.pool-pill-err { background:color-mix(in srgb,var(--destructive,#dc2626) 14%,transparent); color:var(--destructive-text,var(--destructive,#b91c1c)); border-color:transparent; font-weight:550; }
.pool-pill-muted { color:var(--muted-foreground,#666); }
.pool-meter { width:40px; height:5px; border-radius:999px; background:var(--border,#ddd); overflow:hidden; display:inline-flex; }
.pool-meter > span { display:block; height:100%; border-radius:inherit; background:var(--success,#16a34a); }
.pool-meter-warn > span { background:var(--warning,#d97706); }
.pool-meter-err > span { background:var(--destructive,#dc2626); }
.pool-provider-panel { border-top:1px solid var(--border,#ddd); overflow:clip; block-size:auto; opacity:1; transition:block-size 220ms ease,opacity 180ms ease,content-visibility 220ms allow-discrete; transition-behavior:allow-discrete; }
.pool-provider-panel[hidden] { block-size:0; opacity:0; border-top-color:transparent; }
@starting-style { .pool-provider-panel:not([hidden]) { block-size:0; opacity:0; } }
.pool-provider-panel-inner { padding:10px 14px 12px; display:grid; gap:10px; }

/* Container-aware full-width account cards inside each provider (guides/ui-components/card) */
.pool-accounts-stack { display:grid; gap:10px; }
.pool-account-item { container-type:inline-size; border:1px solid var(--border,#e3e6ec); border-radius:10px; background:var(--card,color-mix(in srgb,var(--muted,#f4f4f5) 28%,transparent)); padding:10px 12px; display:grid; gap:10px; transition:border-color 140ms ease,background-color 140ms ease; }
.pool-account-item:hover { border-color:color-mix(in srgb,var(--foreground,#111) 24%,var(--border,#ddd)); }
.pool-account-item-top { display:grid; grid-template-columns:auto minmax(0,1fr) auto; align-items:center; gap:8px; }
.pool-account-item-head { appearance:none; border:0; background:transparent; color:inherit; text-align:left; cursor:pointer; display:grid; gap:3px; min-width:0; padding:2px 4px; border-radius:6px; font:inherit; }
.pool-account-item-head:focus-visible { outline:2px solid var(--ring,#888); outline-offset:2px; }
.pool-account-item-metrics { display:grid; grid-template-columns:repeat(auto-fit,minmax(230px,1fr)); gap:8px; padding-left:28px; font-variant-numeric:tabular-nums; }
.pool-quota-tile { min-width:0; border:1px solid color-mix(in srgb,var(--border,#ddd) 85%,transparent); border-radius:8px; background:var(--background,transparent); padding:8px 10px; display:grid; gap:5px; }
.pool-account-item-actions { display:flex; align-items:center; gap:4px; shrink:0; }
.pool-account-configure-btn { appearance:none; border:1px solid var(--border,#ddd); background:var(--background,transparent); color:var(--foreground,inherit); border-radius:7px; padding:5px 11px; font:500 12px/1.3 inherit; cursor:pointer; white-space:nowrap; transition:background-color 120ms ease,border-color 120ms ease; }
.pool-account-configure-btn:hover { background:var(--accent,color-mix(in srgb,var(--foreground,#111) 7%,transparent)); }
.pool-account-configure-btn:focus-visible { outline:2px solid var(--ring,#888); outline-offset:2px; }
@container (max-width:480px) {
  .pool-account-item-top { grid-template-columns:auto minmax(0,1fr); }
  .pool-account-item-actions { grid-column:2; justify-content:flex-end; }
  .pool-account-item-metrics { padding-left:0; grid-template-columns:minmax(0,1fr); }
}

/* Native <progress> styling (guides/ui-components/progress) */
.pool-progress-wrap { position:relative; display:flex; align-items:center; width:100%; height:7px; }
.pool-progress { appearance:none; -webkit-appearance:none; width:100%; height:7px; border:0; border-radius:999px; overflow:hidden; background:var(--muted,#e5e7eb); accent-color:var(--primary,#2563eb); }
.pool-progress::-webkit-progress-bar { background:var(--muted,#e5e7eb); border-radius:999px; }
.pool-progress::-webkit-progress-value { background:var(--primary,#2563eb); border-radius:999px; transition:width 200ms ease; }
.pool-progress::-moz-progress-bar { background:var(--primary,#2563eb); border-radius:999px; }
.pool-progress-warn { accent-color:var(--warning,#d97706); }
.pool-progress-warn::-webkit-progress-value { background:var(--warning,#d97706); }
.pool-progress-warn::-moz-progress-bar { background:var(--warning,#d97706); }
.pool-progress-err { accent-color:var(--destructive,#dc2626); }
.pool-progress-err::-webkit-progress-value { background:var(--destructive,#dc2626); }
.pool-progress-err::-moz-progress-bar { background:var(--destructive,#dc2626); }
.pool-progress-sm { height:4px; }
.pool-progress-limit-mark { position:absolute; top:-1px; bottom:-1px; width:1.5px; background:var(--foreground,#111); opacity:.7; pointer-events:none; }

/* Account detail modal with tabs (guides/ui-components/dialog + guides/ui-components/tabs) */
.pool-modal-shell { overscroll-behavior:contain; width:min(94vw,60rem); max-width:60rem; }
.pool-modal-header { padding:16px 20px 12px; border-bottom:1px solid var(--border,#ddd); background:var(--card,var(--background,white)); }
.pool-tablist { display:flex; align-items:center; gap:4px; padding:0 16px; border-bottom:1px solid var(--border,#ddd); overflow-x:auto; scroll-snap-type:x proximity; background:var(--card,var(--background,white)); }
.pool-tab { appearance:none; border:0; border-bottom:2px solid transparent; background:transparent; color:var(--muted-foreground,#666); padding:10px 12px; font:500 13px/1.2 inherit; cursor:pointer; display:inline-flex; align-items:center; gap:6px; white-space:nowrap; scroll-snap-align:start; transition:color 140ms ease,border-color 140ms ease; }
.pool-tab:hover { color:var(--foreground,#111); }
.pool-tab:focus-visible { outline:2px solid var(--ring,#888); outline-offset:-2px; border-radius:4px; }
.pool-tab-active { color:var(--foreground,#111); border-bottom-color:var(--foreground,#111); font-weight:600; }
.pool-tab-badge { font-size:10.5px; line-height:1; padding:2px 6px; border-radius:999px; background:var(--muted,#e5e7eb); color:var(--foreground,inherit); font-variant-numeric:tabular-nums; }
.pool-modal-body { overflow-y:auto; overscroll-behavior:contain; padding:16px 20px; min-height:260px; }
.pool-modal-footer { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px; padding:12px 20px; border-top:1px solid var(--border,#ddd); background:var(--card,var(--background,white)); }

/* Modern form validation (:user-invalid) & responsive grids */
.pool-modern-input:user-invalid { border-color:var(--destructive,#dc2626); box-shadow:0 0 0 1px color-mix(in srgb,var(--destructive,#dc2626) 35%,transparent); }
.pool-form-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:12px; }
.pool-quota-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(270px,1fr)); gap:10px; }
.pool-quota-card { border:1px solid var(--border,#ddd); border-radius:8px; padding:10px 12px; display:grid; gap:6px; background:var(--card,transparent); }

@media (prefers-reduced-motion:reduce) { .pool-provider-card,.pool-provider-trigger,.pool-provider-panel,.pool-provider-trigger svg,.pool-progress::-webkit-progress-value,.pool-tab,.pool-account-item { transition:none!important; } }
`;

export function AccountSettingsStyle() {
  return <style>{accountSettingsCss}</style>;
}
