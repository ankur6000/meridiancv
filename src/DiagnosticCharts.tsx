import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { SavedAnalysis } from './OverviewPanel';

const colors = ['#59bd9b', '#e7a166', '#8d86c8'];
const tooltipStyle = { background: 'var(--tooltip)', border: '1px solid var(--line)', borderRadius: 10, fontSize: 12 };

export default function DiagnosticCharts({ report }: { report?: SavedAnalysis }) {
  const keywordData = [
    { name: 'Matched', count: report?.result.keywords?.matched.length ?? 0 },
    { name: 'Missing priority', count: report?.result.keywords?.missing.length ?? 0 },
    { name: 'Weak phrases', count: report?.result.keywords?.weakPhrases.length ?? 0 },
  ];
  const funnelData = report?.result.funnel ?? [];
  return <div className="dashboard-grid diagnostic-insights">
    <div className="panel insight-chart-panel"><div className="panel-heading"><div><div className="section-kicker">JOB DESCRIPTION SIGNALS</div><h2>Keyword gap distribution</h2></div><span className="select-pill">{report?.result.keywords?.missing.length ?? 0} priority gaps</span></div>{report ? <><div className="insight-chart"><ResponsiveContainer width="100%" height="100%"><BarChart data={keywordData} layout="vertical" margin={{ top: 4, right: 18, bottom: 0, left: 4 }}><CartesianGrid horizontal={false} stroke="var(--chart-grid)" strokeDasharray="3 5"/><XAxis type="number" allowDecimals={false} axisLine={false} tickLine={false} tick={{ fill: 'var(--muted)', fontSize: 10 }}/><YAxis type="category" dataKey="name" width={105} axisLine={false} tickLine={false} tick={{ fill: 'var(--muted)', fontSize: 10 }}/><Tooltip contentStyle={tooltipStyle}/><Bar dataKey="count" name="Phrases" barSize={14} radius={[0, 6, 6, 0]}>{keywordData.map((entry,index)=><Cell key={entry.name} fill={colors[index]}/>)}</Bar></BarChart></ResponsiveContainer></div><div className="insight-chart-legend">{keywordData.map((item,index)=><span key={item.name}><i style={{ background: colors[index] }}/>{item.name}<b>{item.count}</b></span>)}</div></> : <div className="overview-empty">Keyword distribution appears after you save an analysis.</div>}</div>
    <div className="panel insight-chart-panel"><div className="panel-heading"><div><div className="section-kicker">SIMULATED SCREENING PATH</div><h2>ATS funnel estimate</h2></div><span className="select-pill">Directional</span></div>{funnelData.length ? <><div className="insight-chart"><ResponsiveContainer width="100%" height="100%"><BarChart data={funnelData} layout="vertical" margin={{ top: 4, right: 18, bottom: 0, left: 4 }}><CartesianGrid horizontal={false} stroke="var(--chart-grid)" strokeDasharray="3 5"/><XAxis type="number" domain={[0,100]} unit="%" axisLine={false} tickLine={false} tick={{ fill: 'var(--muted)', fontSize: 10 }}/><YAxis type="category" dataKey="stage" width={145} axisLine={false} tickLine={false} tick={{ fill: 'var(--muted)', fontSize: 9 }}/><Tooltip formatter={(value)=>[`${value}%`,'Estimated pass rate']} contentStyle={tooltipStyle}/><Bar dataKey="probability" name="Estimated pass rate" fill="#d9b976" barSize={16} radius={[0,7,7,0]}/></BarChart></ResponsiveContainer></div><small className="funnel-caption">AI-generated stage estimates are illustrative and do not predict hiring outcomes.</small></> : <div className="overview-empty">Stage estimates appear when the saved report contains funnel data.</div>}</div>
  </div>;
}
