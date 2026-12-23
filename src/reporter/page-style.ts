export const css = `
:root{font-size:16px;color-scheme:light;--paper:#f4eee0;--ink:#1b1714;--soft:#5a5148;--red:#8b1a1a;--hair:#1b171455}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:1.0625rem/1.42 "Times New Roman",Times,"Liberation Serif",serif;font-variant-numeric:lining-nums;overflow-wrap:anywhere}
main{max-width:80rem;margin-inline:auto;padding:.85rem clamp(1rem,3vw,2.25rem) 2.5rem}
h1,h2,h3,p,ul,ol,dl,dd{margin:0}
a{color:inherit;text-underline-offset:.16em}a:hover{color:var(--red)}
a:focus-visible,summary:focus-visible,code:focus-visible{outline:2px solid var(--red);outline-offset:3px}
.masthead{text-align:center;font-weight:bold;font-size:clamp(2.4rem,8vw,6.1rem);line-height:.98;letter-spacing:-.04em;padding:.06em 0 .13em}
.edition{display:flex;flex-wrap:wrap;justify-content:space-between;gap:.15rem 1rem;border-top:4px double;border-bottom:1px solid;padding:.33rem 0;font-size:1rem}
.edition strong{color:var(--red)}
.glossary,.next{margin-top:.5rem;font-size:1rem}
.front{display:grid;grid-template-columns:minmax(0,19fr) minmax(0,59fr) minmax(0,22fr);grid-template-rows:auto 1fr;grid-template-areas:'numbers story desk' 'numbers deaths desk';margin-top:1rem}
.front:not(:has(.desk)){grid-template-columns:minmax(0,1fr) minmax(0,3fr);grid-template-areas:'numbers story' 'numbers deaths'}
.front:has(.desk):not(:has(.deaths)){grid-template-columns:repeat(2,minmax(0,1fr));grid-template-areas:'story story' 'numbers desk';row-gap:1rem}
.front:has(.desk):not(:has(.deaths)) .lead{padding:0;border:0}
.front>*{min-width:0}
.lead,.deaths{padding-inline:clamp(.85rem,2vw,1.4rem);border-inline-start:1px solid var(--hair)}
.lead{grid-area:story}
.deaths{grid-area:deaths;margin:0;padding-top:1rem}
.desk{grid-area:desk;align-self:stretch;padding-inline-start:clamp(.85rem,2vw,1.4rem);border-inline-start:1px solid var(--hair)}
.figures{grid-area:numbers;padding-inline-end:clamp(.85rem,2vw,1.4rem)}
h1{font-size:clamp(2.2rem,5.4vw,4.35rem);line-height:.98;letter-spacing:-.035em;text-align:center;text-wrap:balance}
.standfirst{font-size:1.3rem;font-style:italic;text-align:center;text-wrap:balance;line-height:1.25;margin:.55rem auto .65rem}
.story{columns:2;column-gap:1.5rem;column-rule:1px solid var(--hair);hyphens:manual;text-align:justify;margin-top:.7rem}
/* A column break needs two lines on both sides, so paragraphs up to three lines stay together. */
.story p{orphans:2;widows:2}
.story p+p{margin-top:.45rem}
.story p:first-child::first-letter{float:left;font-size:3.8rem;font-weight:bold;line-height:.8;padding:.1em .1em 0 0}
h2{font-size:1.15rem;line-height:1.15;border-top:3px solid;border-bottom:1px solid;padding:.25rem 0;margin-bottom:.5rem}
h3{font-size:1.3rem;line-height:1.13;text-wrap:balance}
.desk section:first-child{margin-top:0}
.needs ol,section ul{padding-left:1.3rem;margin-top:.3rem}
.needs li+li,section li+li{margin-top:.22rem}
.needs ol>li{padding:0 0 .4rem;border-bottom:1px solid var(--hair)}
.needs ol>li::marker{font-weight:bold}
.action-notes{margin-top:.45rem}
.action-notes small{display:block;font-size:1rem}
.pr-links{list-style:none;padding:0;margin:.12rem 0 0;display:flex;flex-wrap:wrap;gap:.06rem .7rem}
.pr-links li{margin:0}
.numbers div{padding:.25rem 0 .4rem;border-bottom:1px solid var(--hair);min-width:0}
.numbers dt,code,pre{font-size:1rem}
.numbers dd{font-size:1.95rem;font-weight:bold;line-height:1.05}
.numbers .measure dd{font-size:1.25rem}
.verdicts div{display:flex;justify-content:space-between;gap:.5rem;padding:.25rem 0;border-bottom:1px solid var(--hair)}
.verdicts dd{font-weight:bold;white-space:nowrap;flex:none}
section{margin-top:1.25rem}
table{width:100%;border-collapse:collapse;table-layout:fixed}
th,td{border-top:1px solid var(--hair);text-align:left;vertical-align:top;padding:.25rem .55rem .25rem 0}
tbody th{width:37%;font-weight:normal}
tbody tr:last-child{border-bottom:1px solid var(--hair)}
.test-tables,.bug-briefs{display:grid;gap:.75rem 1.2rem}
.test-tables{grid-template-columns:repeat(auto-fit,minmax(min(100%,20rem),1fr));align-items:start}
.scorecard thead th:first-child{width:25%}
.test-tables table{table-layout:auto}
.test-tables th:last-child,.test-tables td:last-child{width:1%;padding-right:0;overflow-wrap:normal}
.test-tables a{overflow-wrap:anywhere}
.test-tables .numbered-pr{white-space:nowrap}
.bug-briefs{grid-template-columns:repeat(4,minmax(0,1fr));margin-top:.45rem}
.assertion-line{overflow-x:auto}
.assertion-line code{font-size:1rem;letter-spacing:-.03em;white-space:pre-wrap;overflow-wrap:normal}
.assertion-piece{display:inline-block;max-inline-size:100%;vertical-align:top;white-space:normal}
.assertion-piece span{white-space:pre}
.bug-briefs article{border-inline-start:1px solid var(--hair);padding-inline-start:.7rem}
.bug-briefs p+p,.note{margin-top:.3rem}
.note{color:var(--soft)}
.known-bugs{margin-top:.65rem}
.notices{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,10.5rem),1fr));gap:.65rem;margin-top:.45rem}
.notice{border-top:1px solid var(--hair);padding-top:.38rem;min-width:0}
.notice-source{white-space:pre-wrap;overflow-wrap:normal}
.notice-source[data-line]::before{content:attr(data-line) ' │ ';user-select:none}
.notice-piece{display:inline-block;max-inline-size:100%;vertical-align:top;overflow-wrap:anywhere}
.notice>.notice-source{display:block;margin-top:.3rem}
.notice .operator-change{margin-top:.3rem;font-size:1.35em;font-weight:bold}
.operator-change code{font-size:inherit}
.notice .proof{font-size:1rem;margin-top:.22rem}
summary{cursor:pointer;font-weight:bold;margin-top:.3rem}
.receipt-index:not([open])+#receipt-list>details:not(:target){display:none}
#receipt-list>details:target>summary{outline:2px solid var(--red);outline-offset:3px}
pre{max-inline-size:100%;white-space:pre-wrap;overflow-wrap:anywhere;overflow-x:auto}
code{font-family:Consolas,Menlo,"Liberation Mono",monospace;overflow-wrap:anywhere}
footer{border-top:4px double;margin-top:1rem;padding-top:.4rem;font-size:1rem}
@media(max-width: 58rem){
.front,.front:not(:has(.desk)){grid-template-columns:repeat(2,minmax(0,1fr));grid-template-rows:auto;grid-template-areas:'story story' 'numbers desk' 'deaths deaths';row-gap:1.25rem}
.front:not(:has(.desk)){grid-template-areas:'story story' 'numbers numbers' 'deaths deaths'}
.lead,.deaths{padding:0;border:0}
.bug-briefs{grid-template-columns:repeat(auto-fit,minmax(min(100%,14rem),1fr))}
}
@media(max-width: 40rem){
.front,.front:not(:has(.desk)){grid-template-columns:minmax(0,1fr);grid-template-areas:'story' 'desk' 'numbers' 'deaths'}
.front:not(:has(.desk)){grid-template-areas:'story' 'numbers' 'deaths'}
.front:has(.desk):not(:has(.deaths)){grid-template-columns:minmax(0,1fr);grid-template-areas:'story' 'desk' 'numbers'}
.desk,.figures{padding:0;border:0}
.story{columns:1;text-align:left;hyphens:manual}
.numbers{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 1rem}
.bug-briefs,.test-tables,.notices{grid-template-columns:minmax(0,1fr)}
.bug-briefs article{border-inline-start:0;padding-inline-start:0;border-bottom:1px solid var(--hair);padding-bottom:.5rem}
}
@media print{
:root{--paper:#fff;--ink:#000;--soft:#000;--red:#000;--hair:#000}
.notice,.bug-briefs article,tr{break-inside:avoid}
.receipt-index:not([open])+#receipt-list{display:none}
}
`;

export const demoCss = `
.demo .story>p:first-child{break-inside:avoid}
.demo .story--short{columns:1;hyphens:manual;text-align:left}
.demo .story--short p:first-child::first-letter{float:none;font:inherit;padding:0}
.demo .test-tables table{table-layout:fixed}
.demo .test-tables th:last-child,.demo .test-tables td:last-child{width:50%}
.demo .front:not(:has(.notice)){grid-template-columns:minmax(0,1fr);grid-template-rows:auto;grid-template-areas:none;row-gap:1rem}
.demo .front:not(:has(.notice))>*{grid-area:auto;padding:0;border:0}
.demo .front:not(:has(.notice)) .numbers{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:0 1rem}
.demo .front:not(:has(.notice)) .verdicts{display:flex;flex-wrap:wrap;gap:0 1rem}
@media(max-width: 40rem){
.demo .front:not(:has(.notice)) .numbers{grid-template-columns:repeat(2,minmax(0,1fr))}
}
`;
