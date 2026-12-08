/**
 * Small additions for phones, added to each screen as it is served. Nothing
 * here applies on a desktop or tablet-width screen: there the three apps
 * look exactly as they always did.
 */
const IOS = '@supports (-webkit-touch-callout:none){input[type=date],input[type=time],input[type=datetime-local],input[type=month]{-webkit-appearance:none;appearance:none;min-height:2.5em}' +
  'input::-webkit-date-and-time-value{text-align:left}}html{-webkit-text-size-adjust:100%;text-size-adjust:100%}';
export const PHONE_CSS: Record<string, string> = {
  forms: '<style>' + IOS + '</style>',
  /* Dashboard: buttons, pickers and fields big enough for a finger. */
  dash: '<style>' + IOS + '@media (max-width:760px),(pointer:coarse) and (max-height:500px){.btn,.side-foot button,#logoutBtn{min-height:40px}.stage-ord button{min-width:38px;min-height:34px}.btn{padding-top:8px;padding-bottom:8px}' +
    'select,input[type=text],input[type=number],input[type=date],input[type=search],input[type=password],input:not([type]){min-height:40px}' +
    'input[type=checkbox],input[type=radio]{min-width:18px;min-height:18px}}</style>',
  /* Marketing: the same, and the row of status tabs scrolls instead of squeezing. */
  mkt: '<style>' + IOS + '@media (max-width:860px){.pill-t{min-height:38px;padding:8px 13px}.ktog{padding:10px 10px}.sel,.date-in{min-height:42px}' +
    '.ctrl-bar>.seg{grid-auto-columns:minmax(70px,1fr);overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none}.ctrl-bar>.seg::-webkit-scrollbar{display:none}' +
    '.seg button{min-height:40px}}</style>',
  /* Container Tracker is built from the same parts as Marketing. */
  trk: '<style>' + IOS + '@media (max-width:860px){.pill-t{min-height:38px;padding:8px 13px}.ktog{padding:10px 10px}.sel,.date-in{min-height:42px}' +
    '.ctrl-bar>.seg{grid-auto-columns:minmax(70px,1fr);overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none}.ctrl-bar>.seg::-webkit-scrollbar{display:none}' +
    '.seg button{min-height:40px}}@media (max-width:359px){#view .btn-ghost,#view .btn-sm{padding-left:9px;padding-right:9px;font-size:12px}}</style>'
};
