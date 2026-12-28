/** Shared account-card layout; colours follow the host's light/dark theme. */
export const accountSettingsCss = `
.pool-settings { --pool-control:32px; --pool-field:420px; --pool-number:112px; font-size:14px; line-height:1.5; }
.pool-subscription { --pool-control:36px; }
.pool-subscription .pool-settings-field { font-size:13px; }
.pool-settings-section { border-top:1px solid var(--border,#ddd); padding-top:16px; display:grid; grid-template-columns:minmax(0,1fr); gap:12px; min-width:0; }
.pool-settings-heading { margin:0; font-size:14px; line-height:20px; font-weight:600; }
.pool-settings-help { margin:0; color:var(--muted-foreground,#666); font-size:12px; line-height:18px; }
.pool-settings-field { display:grid; grid-template-columns:minmax(0,1fr); gap:6px; min-width:0; font-size:14px; }
.pool-settings-control { box-sizing:border-box; width:100%; min-width:0; height:var(--pool-control); border:1px solid var(--input,#ddd); border-radius:6px; background:var(--background,white); color:inherit; padding:6px 10px; font:inherit; font-size:14px; }
/* WebKit counts the clipped label of a select as page overflow and ignores overflow:hidden on it. */
select.pool-settings-control { contain:paint; }
.pool-settings-control.pool-settings-wide { width:100%; max-width:420px; }
.pool-settings-control:focus-visible { outline:2px solid var(--ring,#888); outline-offset:2px; }
.pool-settings-control:disabled, fieldset:disabled .pool-settings-control { opacity:.5; cursor:not-allowed; }
.pool-settings-fields { display:grid; grid-template-columns:minmax(0,1fr); gap:12px; border:0; margin:0; padding:0; min-width:0; }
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
.pool-settings-picks { max-height:320px; overflow-y:auto; margin:0; padding:0; list-style:none; border:1px solid var(--border,#ddd); border-radius:6px; }
.pool-settings-picks li + li { border-top:1px solid var(--border,#ddd); }
.pool-settings-picks .pool-settings-toggle { align-items:flex-start; padding:6px 10px; }
.pool-settings-picks .pool-settings-toggle input { margin-top:2px; }
.pool-settings-toggle input:disabled { opacity:.5; }
.pool-settings-status { min-height:18px; font-size:12px; line-height:18px; color:var(--muted-foreground,#666); margin:0; }
.pool-settings-error { font-size:12px; line-height:18px; color:var(--destructive-text,#b42318); }
.pool-settings-schedule { display:grid; gap:12px; padding:12px 0; border-top:1px solid var(--border,#ddd); border-bottom:1px solid var(--border,#ddd); }
.pool-settings-days { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:4px; }
.pool-settings-days, .pool-settings-times { grid-column:2/-1; }
.pool-settings-days .pool-settings-toggle { font-size:12px; gap:4px; }
.pool-settings-times { display:grid; grid-template-columns:var(--pool-number) var(--pool-number); gap:12px; }
.pool-settings-schedule-actions { display:flex; flex-wrap:wrap; gap:8px; }
.pool-settings button:not([data-dialog-close]) { box-sizing:border-box; height:var(--pool-control); min-height:var(--pool-control); width:auto; max-width:100%; white-space:nowrap; padding:6px 10px; border:1px solid var(--input,#ddd); border-radius:6px; font:inherit; font-size:12px; line-height:18px; justify-self:start; }
.pool-settings .pool-settings-remove { width:36px!important; padding:0!important; font-size:18px!important; }
.pool-settings button[data-dialog-close] { width:28px; height:28px; padding:0; border:0; background:transparent; }
.pool-settings footer, .pool-settings .pool-settings-footer { display:flex; flex-wrap:wrap; justify-content:flex-start; gap:8px; }
.pool-settings button.pool-settings-link { border-color:transparent; background:transparent; padding-inline:4px; color:var(--muted-foreground,#666); }
.pool-settings button.pool-settings-link:not(:disabled):hover { color:var(--foreground,#222); text-decoration:underline; }
.pool-settings button.pool-settings-link:disabled { opacity:.5; }
.pool-account-card { border:1px solid var(--border,#ddd); border-radius:8px; padding:12px; min-width:0; background:var(--card,var(--background,white)); }
.pool-account-card details { border-top:1px solid var(--border,#ddd); }
.pool-account-card > details { margin-block:0; }
.pool-account-card > :not(details) + details { margin-top:12px; }
.pool-account-card summary { cursor:pointer; padding:12px 0; }
.pool-account-card summary span { display:inline-block; margin-inline-start:15px; font-size:12px; color:var(--muted-foreground,#666); overflow-wrap:anywhere; }
.pool-weekly-step { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto; align-items:end; gap:8px; max-width:420px; }
.pool-weekly-step .pool-settings-control { width:100%; }
.pool-browser-section { display:grid; gap:8px; min-width:0; }
.pool-browser-actions { display:flex; flex-wrap:wrap; align-items:center; gap:4px 12px; }
.pool-browser-link { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:end; gap:8px; }
.pool-browser-link .pool-settings-control { width:100%; }
/* The words under a checkbox belong to it. */
.pool-settings-toggle + .pool-settings-help { margin-top:-12px; padding-inline-start:24px; }
/* All setting labels and controls share the same left edge at every width. */
.pool-settings-inline { grid-template-columns:minmax(0,1fr); justify-items:start; }
.pool-settings-inline > .pool-settings-control { grid-column:1; }
.pool-settings-control { width:var(--pool-field); max-width:100%; }
.pool-settings-project { grid-template-columns:minmax(0,var(--pool-field)) 36px; justify-content:start; }
.pool-settings-project-name { grid-column:1/-1; }
.pool-settings-project-add > .pool-settings-control { grid-column:1; }
.pool-settings-days, .pool-settings-times { grid-column:1; min-width:0; }
.pool-settings-days { display:flex; flex-wrap:wrap; gap:8px 16px; }
.pool-settings-times { display:flex; flex-wrap:wrap; gap:12px; }
.pool-settings-times .pool-settings-control { width:var(--pool-number); }
.pool-settings-times .pool-settings-field { min-width:0; }
.pool-settings-schedule-fields .pool-settings-control { width:100%; }
.pool-settings-project { grid-template-columns:minmax(0,376px) 36px; min-width:0; }
.pool-settings-project-name { min-width:0; }
.pool-settings-toggle { min-width:0; }
.pool-settings-project > .pool-settings-control { width:100%; }
.pool-settings-rules { display:grid; gap:0; min-width:0; max-height:240px; overflow-y:auto; }
.pool-settings-rule { padding:6px 0; gap:4px 8px; }
.pool-settings-rule-main { display:flex; flex-wrap:wrap; align-items:center; gap:4px 8px; min-width:0; }
.pool-settings-rule-main .pool-settings-project-name { grid-column:auto; }
.pool-settings-rule-mode { display:inline-flex; align-items:center; padding:1px 6px; border:1px solid var(--border,#ddd); border-radius:4px; font-size:12px; line-height:18px; color:var(--muted-foreground,#666); white-space:nowrap; }
.pool-settings-rule-fallback { grid-column:1/-1; font-size:12px; line-height:16px; min-height:24px; color:var(--muted-foreground,#666); }
.pool-settings-inline:not(.pool-settings-number) > .pool-settings-control { width:100%; max-width:var(--pool-field); }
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
.pool-overview-root { container-type:inline-size; }
.pool-reset-badge { display:inline-block; max-width:100%; padding:2px 6px; border-radius:5px; font-size:12px; line-height:16px; font-weight:550; font-variant-numeric:tabular-nums; background:var(--muted); color:var(--muted-foreground); }
.pool-reset-badge[data-tone="soon"] { --reset-accent:#d99a08; }
.pool-reset-badge[data-tone="urgent"] { --reset-accent:#f87812; font-weight:650; }
.pool-reset-badge:not([data-tone="neutral"]) {
  color:color-mix(in srgb,var(--foreground) 70%,var(--reset-accent));
  background:color-mix(in srgb,var(--reset-accent) 18%,transparent);
  box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--reset-accent) 42%,transparent);
}
.pool-overview-root [data-reset-tone="soon"] { box-shadow:inset 3px 0 #e5ab37; }
.pool-overview-root [data-reset-tone="urgent"] { box-shadow:inset 4px 0 #f87812; background-image:linear-gradient(#f8781214,#f8781214); }
.pool-kpi-strip { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; }
@container (min-width:520px) { .pool-kpi-strip { grid-template-columns:repeat(4,minmax(0,1fr)); } }
.pool-kpi-wide { grid-column:1/-1; font-size:12px; }
.pool-kpi-strip .pool-kpi-val { flex-wrap:wrap; row-gap:0; }
.pool-kpi-card { overflow-wrap:anywhere; background:var(--card,var(--muted,#f8f9fb)); border:1px solid var(--border,#e3e6ec); border-radius:10px; padding:10px 12px; display:grid; gap:2px; min-width:0; }
.pool-kpi-card-button { appearance:none; font:inherit; color:inherit; cursor:pointer; transition:background-color 140ms ease,border-color 140ms ease; }
.pool-kpi-card-button:hover { background:var(--accent,color-mix(in srgb,var(--foreground,#111) 6%,transparent)); border-color:var(--destructive,#dc2626); }
.pool-kpi-card-button:focus-visible { outline:2px solid var(--ring,#888); outline-offset:2px; }
.pool-kpi-label { font-size:11px; line-height:15px; color:var(--muted-foreground,#666); }
.pool-kpi-val { font-size:18px; line-height:22px; font-weight:650; letter-spacing:-0.02em; font-variant-numeric:tabular-nums; display:flex; align-items:baseline; gap:6px; min-width:0; }
.pool-kpi-sub { font-size:11px; font-weight:450; color:var(--muted-foreground,#666); min-width:0; }
`;

export function AccountSettingsStyle() {
  return <style>{accountSettingsCss}</style>;
}
