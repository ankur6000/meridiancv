import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { FileSearch2, LockKeyhole, ScanLine } from 'lucide-react';

export function AppPreloader({ visible, onComplete }: { visible: boolean; onComplete: () => void }) {
  const [progress, setProgress] = useState(8);
  const [status, setStatus] = useState('Initializing resume intelligence');

  useEffect(() => {
    if (!visible) return;
    const ticker = window.setInterval(() => setProgress((value) => Math.min(94, value + 7 + Math.round(Math.random() * 9))), 105);
    const timer = window.setTimeout(() => {
      setProgress(100);
      setStatus('Your workspace is ready');
      window.setTimeout(onComplete, 180);
    }, 1050);
    return () => { window.clearInterval(ticker); window.clearTimeout(timer); };
  }, [visible, onComplete]);

  useEffect(() => {
    if (!visible) return;
    const labels = ['Initializing resume intelligence', 'Securing your session', 'Preparing your workspace'];
    let index = 0;
    const timer = window.setInterval(() => { index = Math.min(index + 1, labels.length - 1); setStatus(labels[index]); }, 320);
    return () => window.clearInterval(timer);
  }, [visible]);

  return <AnimatePresence>{visible && <motion.div className="app-preloader" initial={{ opacity: 1 }} exit={{ opacity: 0, y: -10, transition: { duration: .32, ease: 'easeOut' } }} role="status" aria-live="polite">
    <div className="preloader-grid" />
    <div className="preloader-lockup"><div className="preloader-vault"><i /><i /><span>m</span></div><div className="preloader-brand">meridian<span>.</span></div><div className="preloader-caption">CAREER INTELLIGENCE, CLEARLY IN VIEW</div></div>
    <div className="preloader-progress"><div className="preloader-progress-track"><i style={{ width: `${progress}%` }} /></div><div><span>{status}</span><b>{progress}%</b></div></div>
  </motion.div>}</AnimatePresence>;
}

const scanStages = [
  { icon: FileSearch2, label: 'Parsing document structure' },
  { icon: ScanLine, label: 'Running the resume audit' },
  { icon: LockKeyhole, label: 'Mapping priority findings' },
  { icon: ScanLine, label: 'Matching role signals' },
];

export function ScanOverlay({ visible }: { visible: boolean }) {
  const [stage, setStage] = useState(0);
  useEffect(() => {
    if (!visible) { setStage(0); return; }
    const timer = window.setInterval(() => setStage((current) => Math.min(current + 1, scanStages.length - 1)), 1700);
    return () => window.clearInterval(timer);
  }, [visible]);
  return <AnimatePresence>{visible && <motion.div className="scan-overlay" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} role="status" aria-live="polite"><motion.div className="scan-progress-card" initial={{ y: 18, scale: .98 }} animate={{ y: 0, scale: 1 }} exit={{ y: 12, scale: .98 }}><div className="scan-loader-orb"><div className="scan-loader-ring"/><ScanLine size={25}/></div><div className="section-kicker">MERIDIAN DEEP AUDIT</div><h2>Reading your resume.</h2><p>Checking structure, writing signals, and role alignment.</p><div className="scan-loader-stages">{scanStages.map((item, index) => { const Icon = item.icon; return <div key={item.label} className={index < stage ? 'scan-stage scan-stage-done' : index === stage ? 'scan-stage scan-stage-active' : 'scan-stage'}><span><Icon size={14}/></span><b>{item.label}</b>{index < stage && <i/>}</div>; })}</div><div className="scan-loader-sweep"><i/></div></motion.div></motion.div>}</AnimatePresence>;
}
