import { useCallback, useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import AuthModal, { type AuthMode, type SessionUser } from './AuthModal';
import PublicSite from './PublicSite';
import AdminPanel from './AdminPanel';
import ReportView from './ReportView';
import OverviewPanel, { type SavedAnalysis } from './OverviewPanel';
import BillingPanel from './BillingPanel';
import Phase2Workspace from './Phase2Workspace';
import PublicResumeShare from './PublicResumeShare';
import { AppPreloader, ScanOverlay } from './LoaderSuite';
import {
  ArrowRight, ArrowUpRight, Bell, Check,
  ChevronDown, ChevronRight, CloudUpload, CreditCard,
  FileCheck2, LayoutDashboard, LifeBuoy, LockKeyhole,
  Menu, Megaphone, Moon, MoreHorizontal, Plus, Search, ShieldCheck, Sparkles,
  Sun, Target, WandSparkles, X,
} from 'lucide-react';

type Page = 'Overview' | 'New analysis' | 'Resume vault' | 'Templates' | 'Career suite' | 'Billing' | 'Admin command';
type WorkspaceNotification={id:string;title:string;body:string;readAt:string|null;createdAt:string};

function App() {
  const adminEntry = window.location.pathname.replace(/\/$/, '').startsWith('/admin');
  const [isPublic, setIsPublic] = useState(true);
  const [page, setPage] = useState<Page>(adminEntry ? 'Admin command' : 'Overview');
  const [dark, setDark] = useState(() => window.localStorage.getItem('meridian-theme') !== 'light');
  const [menuOpen, setMenuOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [jd, setJd] = useState('');
  const [company, setCompany] = useState('');
  const [jobTitle, setJobTitle] = useState('');
  const [scanning, setScanning] = useState(false);
  const [report, setReport] = useState(false);
  const [reportVersion, setReportVersion] = useState(0);
  const [scanError, setScanError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [toast, setToast] = useState('');
  const [authMode, setAuthMode] = useState<AuthMode | null>(null);
  const [sessionUser, setSessionUser] = useState<SessionUser | null>(null);
  const [sessionReady, setSessionReady] = useState(false);
  const [preloaderVisible, setPreloaderVisible] = useState(true);
  const [routeLoading, setRouteLoading] = useState(false);
  const [quickSearchOpen, setQuickSearchOpen] = useState(false);
  const [quickSearch, setQuickSearch] = useState('');
  const [demoMode, setDemoMode] = useState(false);
  const [analysisHistory, setAnalysisHistory] = useState<SavedAnalysis[]>([]);
  const [paymentNotice, setPaymentNotice] = useState('');
  const [paymentTxn, setPaymentTxn] = useState('');
  const [maintenanceMode, setMaintenanceMode] = useState(false);
  const [announcement, setAnnouncement] = useState<{id:string;message:string;audience:string;dismissible:boolean}|null>(null);
  const [announcementDismissed, setAnnouncementDismissed] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [notifications, setNotifications] = useState<WorkspaceNotification[]>([]);
  const uploadRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    fetch('/api/auth/me', { credentials: 'include' }).then((r) => r.json()).then((data) => {
      if (!active) return;
      if (data.user) setSessionUser(data.user);
      if (adminEntry) {
        if (data.user?.role === 'ADMIN') setIsPublic(false);
        else setAuthMode('admin-login');
      }
    }).catch(() => { if (active && adminEntry) setAuthMode('admin-login'); }).finally(() => { if (active) setSessionReady(true); });
    return () => { active = false; };
  }, []);
  useEffect(() => { fetch('/api/health').then((r) => r.json()).then((data) => setDemoMode(Boolean(data.demoMode))).catch(() => undefined); }, []);
  useEffect(() => { let active=true; fetch('/api/phase2/announcement').then((r)=>r.json()).then((data)=>{if(!active)return;setMaintenanceMode(Boolean(data.maintenanceMode));setAnnouncement(data.announcement??null);}).catch(()=>undefined); return()=>{active=false;}; }, []);
  useEffect(() => { window.localStorage.setItem('meridian-theme', dark ? 'dark' : 'light'); }, [dark]);
  useEffect(() => {
    setRouteLoading(true);
    const timer = window.setTimeout(() => setRouteLoading(false), 420);
    return () => window.clearTimeout(timer);
  }, [page, isPublic]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setQuickSearchOpen(true);
      }
      if (event.key === 'Escape') setQuickSearchOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  useEffect(() => {
    if (!sessionUser?.id) { setAnalysisHistory([]); return; }
    fetch('/api/auth/me', { credentials: 'include' }).then((r) => r.json()).then((data) => { if (data.user) setSessionUser((current) => current ? { ...current, ...data.user } : current); }).catch(() => undefined);
    fetch('/api/analyze/history', { credentials: 'include' }).then((r) => r.json()).then((data) => setAnalysisHistory(Array.isArray(data.items) ? data.items : [])).catch(() => setAnalysisHistory([]));
  }, [sessionUser?.id]);
  useEffect(() => {
    if (!sessionUser?.id) { setNotifications([]); return; }
    fetch('/api/phase2/notifications',{credentials:'include'}).then(response=>response.ok?response.json():null).then(data=>{if(data?.items)setNotifications(data.items);}).catch(()=>undefined);
  },[sessionUser?.id]);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const txn = params.get('merchantTxnId') ?? params.get('merchant_txn_id');
    if (!txn) return;
    setPaymentTxn(txn);
    fetch(`/api/payments/sabpaisa/callback?merchantTxnId=${encodeURIComponent(txn)}`).then((r) => r.json()).then((data) => {
      setPaymentNotice(data.status === 'SUCCESS' ? 'Payment verified. Your analysis credit is ready.' : `Payment status: ${data.status ?? 'pending'}. We will update your credit after confirmation.`);
      if (data.status === 'SUCCESS') fetch('/api/auth/me', { credentials: 'include' }).then((r) => r.json()).then((session) => { if (session.user) setSessionUser(session.user); }).catch(() => undefined);
    }).catch(() => setPaymentNotice('We could not verify the payment just yet. Please check Billing again shortly.'));
    window.history.replaceState({}, '', window.location.pathname);
  }, []);

  if (!isPublic && (sessionUser?.status === 'FROZEN' || sessionUser?.status === 'BLOCKED')) return <div className="account-locked-screen"><div className="account-lock-card"><div className="account-lock-mark"><LockKeyhole size={23}/></div><div className="eyebrow"><span/> ACCOUNT STATUS</div><h1>{sessionUser.status === 'FROZEN' ? 'Account Frozen — Contact Support' : 'Account unavailable'}</h1><p>{sessionUser.freezeReason || 'Your account is temporarily unavailable. Please contact support for assistance.'}</p><a className="button button-primary" href={`mailto:${import.meta.env.VITE_SUPPORT_EMAIL ?? 'upadhyayankur303@gmail.com'}`}>Contact support <ArrowRight size={14}/></a><button className="account-signout" onClick={async()=>{await fetch('/api/auth/logout',{method:'POST',credentials:'include'});setSessionUser(null);setIsPublic(true);}}>Sign out</button></div></div>;

  const notify = (message: string) => {
    setToast(message);
    window.setTimeout(() => setToast(''), 2800);
  };
  const toggleNotifications=()=>{const open=!notificationsOpen;setNotificationsOpen(open);if(open)fetch('/api/phase2/notifications',{credentials:'include'}).then(response=>response.ok?response.json():null).then(data=>{if(data?.items)setNotifications(data.items);}).catch(()=>undefined);};
  const markNotificationRead=(item:WorkspaceNotification)=>{if(item.readAt)return;setNotifications(items=>items.map(current=>current.id===item.id?{...current,readAt:new Date().toISOString()}:current));void fetch(`/api/phase2/notifications/${encodeURIComponent(item.id)}/read`,{method:'PATCH',credentials:'include'}).catch(()=>undefined);};
  const markAllNotificationsRead=()=>{setNotifications(items=>items.map(item=>({...item,readAt:item.readAt??new Date().toISOString()})));void fetch('/api/phase2/notifications/read-all',{method:'PATCH',credentials:'include'}).catch(()=>undefined);};
  const chooseFile = (chosen: File | undefined) => {
    if (!chosen) return;
    const allowed = ['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'];
    if (!allowed.includes(chosen.type)) { setScanError('Upload a PDF or DOCX file to continue.'); return; }
    setScanError(''); setFile(chosen); setPage('New analysis'); setReport(false);
  };
  const runScan = async () => {
    if (!sessionUser) { setAuthMode('login'); return; }
    if (!file) { setScanError('Choose a resume to start your analysis.'); return; }
    setScanning(true); setScanError('');
    try {
      const body = new FormData(); body.append('resume', file); body.append('jobDescription', jd); body.append('company', company); body.append('jobTitle', jobTitle);
      const response = await fetch('/api/analyze', { method: 'POST', body, credentials: 'include' });
      const data = await response.json();
      if (response.status === 402) { setPage('Billing'); notify(data.error ?? 'Add an analysis credit to continue.'); return; }
      if (!response.ok) throw new Error(data.error ?? 'Analysis could not be completed.');
      sessionStorage.setItem('meridian-last-report', JSON.stringify(data));
      setAnalysisHistory((items) => [{ ...data, resume: data.resumeName, company: company || null, jobTitle: jobTitle || null, createdAt: data.createdAt ?? new Date().toISOString(), result: data } as SavedAnalysis, ...items]);
      setSessionUser((current) => current ? { ...current, scanCredits: Math.max(0, (current.scanCredits ?? 0) - 1) } : current);
      setReportVersion((version) => version + 1);
      setReport(true);
      if (data.aiComparison?.mode === 'dual') notify(data.cacheHit ? `Using the best result from a previous Gemini + Grok comparison (${data.aiComparison.selectedProvider}).` : `${data.aiComparison.selectedProvider} delivered the stronger ATS report after Gemini and Grok were compared.`);
      else if (data.aiComparison?.mode === 'fallback') notify(`${data.aiComparison.selectedProvider} completed the audit after the preferred AI provider was unavailable.`);
    } catch (error) {
      setScanError(error instanceof Error ? error.message : 'Analysis could not be completed. Sign in and check the API configuration.');
    } finally { setScanning(false); }
  };
  const openSavedReport = (item?: SavedAnalysis) => {
    if (!item) { setPage('Resume vault'); return; }
    sessionStorage.setItem('meridian-last-report', JSON.stringify({ ...item.result, id: item.id, assetId: item.assetId, resumeName: item.resume }));
    setReportVersion((version) => version + 1);
    setFile(null); setPage('New analysis'); setReport(true);
  };

  const navItems: { label: Page | 'Admin Console'; displayLabel?: string; icon: typeof LayoutDashboard; section?: string }[] = [
    { label: 'Overview', icon: LayoutDashboard, section: 'WORKSPACE' },
    { label: 'New analysis', icon: Target }, { label: 'Resume vault', icon: FileCheck2 },
    { label: 'Templates', icon: WandSparkles, section: 'CAREER TOOLS' },
    { label: 'Career suite', displayLabel: 'Career suite', icon: Sparkles },
    { label: 'Billing', displayLabel: 'Pricing', icon: CreditCard, section: 'ACCOUNT' }, { label: 'Admin Console', icon: ShieldCheck },
  ];
  const openAdminPortal = () => {
    setPage('Admin command'); window.history.pushState({}, '', sessionUser?.role === 'ADMIN' ? '/admin' : '/admin/login');
    if (sessionUser?.role === 'ADMIN') setIsPublic(false);
    else { setIsPublic(true); setAuthMode('admin-login'); }
  };
  const handleAuthenticated = (user: SessionUser) => {
    const adminSignIn = authMode === 'admin-login' && user.role === 'ADMIN';
    setSessionUser(user); setIsPublic(false); setPage(adminSignIn ? 'Admin command' : 'Overview'); setAuthMode(null);
    window.history.pushState({}, '', adminSignIn ? '/admin' : '/');
    notify(`Welcome, ${user.fullName.split(' ')[0]}.`);
  };

  const completePreloader = useCallback(() => setPreloaderVisible(false), []);
  const publicShareToken = window.location.pathname.match(/^\/share\/([A-Za-z0-9_-]+)\/?$/)?.[1];
  if (publicShareToken) return <PublicResumeShare token={publicShareToken}/>;
  if (maintenanceMode && isPublic && sessionUser?.role !== 'ADMIN' && !adminEntry) return <div className="p2-maintenance"><div className="p2-maintenance-card"><div className="public-mark">m</div><div className="section-kicker">MERIDIAN · TEMPORARY MAINTENANCE</div><h1>We’ll be back shortly.</h1><p>We’re making a few improvements. Your private resume files and account remain protected.</p><a className="button button-primary" href="mailto:upadhyayankur303@gmail.com">Contact support <ArrowRight size={14}/></a></div></div>;
  const showAnnouncement=Boolean(announcement&&!announcementDismissed&&((announcement.audience==='ALL_VISITORS')||(announcement.audience==='DASHBOARD_ONLY'&&!isPublic)||(announcement.audience==='FREE_USERS'&&sessionUser&&(sessionUser.scanCredits??0)>0)));
  return <><AppPreloader visible={preloaderVisible} onComplete={completePreloader} />{showAnnouncement&&announcement&&<div className="p2-site-banner"><Megaphone size={14}/><span>{announcement.message}</span>{announcement.dismissible&&<button onClick={()=>setAnnouncementDismissed(true)} aria-label="Dismiss announcement"><X size={14}/></button>}</div>}{routeLoading && <div className="route-progress" aria-hidden="true"><i /></div>}{isPublic || !sessionReady || !sessionUser ? <><PublicSite paymentNotice={paymentNotice} paymentReceiptUrl={paymentTxn && paymentNotice.startsWith('Payment verified') ? `/api/payments/sabpaisa/${encodeURIComponent(paymentTxn)}/receipt?format=pdf` : undefined} onAdmin={openAdminPortal} onWorkspace={() => { if (sessionUser) setIsPublic(false); else setAuthMode('login'); }} /><AnimatePresence>{authMode && <AuthModal mode={authMode} setMode={setAuthMode} onAuthenticated={handleAuthenticated} />}</AnimatePresence></> : <div className={`app-shell ${dark ? 'theme-dark' : 'theme-light'}`}>
    <aside className={`sidebar ${menuOpen ? 'sidebar-open' : ''}`}>
      <button className="brand-row brand-button" onClick={() => setPage('Overview')}><div className="brand-mark"><span>m</span><i /></div><span className="brand-name">meridian<span className="brand-dot">.</span></span><button className="icon-button mobile-close" onClick={(event) => { event.stopPropagation(); setMenuOpen(false); }}><X size={17} /></button></button>
      <button className="workspace-switch" onClick={() => setAuthMode('login')}><div className="workspace-avatar">{sessionUser?.fullName?.slice(0, 1).toUpperCase() ?? 'A'}</div><div className="workspace-copy"><b>{sessionUser?.fullName ?? 'Alex Morgan'}</b><span>Personal workspace</span></div><ChevronDown size={15} /></button>
      <div className="sidebar-nav">
        {navItems.map((item, index) => <div key={item.label}>
          {item.section && <p className={`nav-section ${index ? 'nav-section-spaced' : ''}`}>{item.section}</p>}
          <button className={`nav-item ${page === item.label || (item.label === 'Admin Console' && page === 'Admin command') ? 'nav-item-active' : ''}`} onClick={() => { if (item.label === 'Admin Console') { openAdminPortal(); setMenuOpen(false); return; } if (window.location.pathname === '/admin') window.history.pushState({}, '', '/'); setPage(item.label); setMenuOpen(false); }}>
            <item.icon size={17} strokeWidth={1.8} /><span>{item.displayLabel ?? item.label}</span>{item.label === 'Resume vault' && <span className="nav-count">{analysisHistory.length}</span>}
          </button>
        </div>)}
      </div>
      <div className="sidebar-bottom">
        <div className="plan-card"><div className="plan-icon"><Sparkles size={15} /></div><div><b>Analysis credits</b><span>{sessionUser?.scanCredits ?? 0} available</span></div><button aria-label="View plans" onClick={() => setPage('Billing')}><ArrowRight size={15} /></button><div className="plan-progress"><i style={{ width: `${Math.min(100, ((sessionUser?.scanCredits ?? 0) / 3) * 100)}%` }} /></div></div>
        <a className="nav-item muted-link" style={{ textDecoration: 'none' }} href={`mailto:${import.meta.env.VITE_SUPPORT_EMAIL ?? 'upadhyayankur303@gmail.com'}?subject=Meridian%20support`}><LifeBuoy size={17} /><span>Help & support</span><ArrowUpRight size={13} /></a>
        <button className="profile-card" onClick={() => setAuthMode('login')}><div className="profile-avatar">{sessionUser?.fullName?.split(' ').map((part) => part[0]).join('').slice(0, 2) ?? 'AM'}</div><div className="profile-copy"><b>{sessionUser?.fullName ?? 'Alex Morgan'}</b><span>{sessionUser?.email ?? 'Sign in to your workspace'}</span></div><MoreHorizontal size={17} /></button>
      </div>
    </aside>
    {menuOpen && <button aria-label="Close menu" className="sidebar-scrim" onClick={() => setMenuOpen(false)} />}

    <main className="main-area">
      <header className="topbar">
        <div className="breadcrumbs"><button className="icon-button mobile-menu" onClick={() => setMenuOpen(true)}><Menu size={18} /></button><span>Workspace</span><ChevronRight size={14} /><b>{page}</b></div>
        <div className="top-actions"><button className="search-box search-trigger" onClick={() => { setQuickSearch(''); setQuickSearchOpen(true); }}><Search size={15} /><span>Search scans, companies, or billing</span><kbd>Ctrl K</kbd></button><div className="session-security"><i />SECURED SESSION</div><button className="icon-button mode-toggle" title="Toggle appearance" onClick={() => setDark(!dark)}>{dark ? <Sun size={17} /> : <Moon size={17} />}</button><div className="p2-notification-wrap"><button className="icon-button notification" aria-label="Notifications" aria-expanded={notificationsOpen} onClick={toggleNotifications}><Bell size={17} />{notifications.some(item=>!item.readAt)&&<i />}</button>{notificationsOpen&&<div className="p2-notification-panel"><div><b>Notifications</b><button onClick={markAllNotificationsRead}>Mark all read</button></div>{notifications.length?notifications.map(item=><button className={`p2-notification-item ${item.readAt?'':'unread'}`} key={item.id} onClick={()=>markNotificationRead(item)}><b>{item.title}</b><span>{item.body}</span><small>{new Date(item.createdAt).toLocaleString()}</small></button>):<p>You’re all caught up.</p>}</div>}</div><button className="top-avatar top-avatar-button" aria-label="Open account" onClick={() => setAuthMode('profile')}>{sessionUser?.fullName?.split(' ').map((part) => part[0]).join('').slice(0, 2) ?? 'AM'}</button></div>
      </header>
      <div className="content-wrap">
        {demoMode && page !== 'Admin command' && <div className="local-demo-notice">Read-only demo preview · dashboard changes are temporary. Connect MongoDB Atlas to enable saved scans and account actions.</div>}
        <AnimatePresence mode="wait">
          <motion.section key={page} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: .22 }}>
            {page === 'Overview' && <OverviewPanel reports={analysisHistory} userName={sessionUser?.fullName ?? 'there'} credits={sessionUser?.scanCredits ?? 0} onNew={() => { setPage('New analysis'); setReport(false); }} onOpen={openSavedReport} />}
            {page === 'New analysis' && <Analysis file={file} jd={jd} setJd={setJd} company={company} setCompany={setCompany} jobTitle={jobTitle} setJobTitle={setJobTitle} scanning={scanning} report={report} reportVersion={reportVersion} scanError={scanError} uploadRef={uploadRef} dragging={dragging} setDragging={setDragging} chooseFile={chooseFile} runScan={runScan} notify={notify} />}
            {page === 'Resume vault' && <Vault reports={analysisHistory} onOpen={openSavedReport} onNew={() => { setPage('New analysis'); setReport(false); }} />}
            {page === 'Templates' && <Templates notify={notify} />}
            {page === 'Career suite' && <Phase2Workspace reports={analysisHistory} notify={notify} />}
            {page === 'Billing' && <BillingPanel notify={notify} user={sessionUser} onSignIn={() => setAuthMode('login')} onProfile={() => setAuthMode('profile')} onRefresh={() => { fetch('/api/auth/me', { credentials: 'include' }).then((r) => r.json()).then((data) => { if (data.user) setSessionUser(data.user); }).catch(() => undefined); }} />}
            {page === 'Admin command' && <AdminPanel notify={notify} isAdmin={sessionUser?.role === 'ADMIN'} onSignIn={() => setAuthMode('admin-login')} />}
          </motion.section>
        </AnimatePresence>
      </div>
    </main>
    <MobileBottomNav page={page} onNavigate={(target) => { if (target === 'Admin command') openAdminPortal(); else setPage(target); setMenuOpen(false); }} />
    <ScanOverlay visible={scanning} />
    <AnimatePresence>{quickSearchOpen && <QuickSearch query={quickSearch} setQuery={setQuickSearch} reports={analysisHistory} onClose={() => setQuickSearchOpen(false)} onNavigate={(target) => { setPage(target); setQuickSearchOpen(false); }} onOpenReport={(item) => { setQuickSearchOpen(false); openSavedReport(item); }} />}</AnimatePresence>
    <AnimatePresence>{toast && <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 6 }} className="toast"><Check size={16} />{toast}</motion.div>}</AnimatePresence>
    <AnimatePresence>{authMode && <AuthModal mode={authMode} setMode={setAuthMode} onAuthenticated={handleAuthenticated} />}</AnimatePresence>
  </div>}</>;
}

function QuickSearch({query,setQuery,reports,onClose,onNavigate,onOpenReport}:{query:string;setQuery:(value:string)=>void;reports:SavedAnalysis[];onClose:()=>void;onNavigate:(target:Page)=>void;onOpenReport:(item:SavedAnalysis)=>void}){
  const pages:Page[]=['Overview','New analysis','Resume vault','Templates','Career suite','Billing','Admin command'];
  const matches=pages.filter((item)=>item.toLowerCase().includes(query.toLowerCase()));
  const reportMatches=reports.filter((item)=>`${item.resume} ${item.company??''} ${item.jobTitle??''}`.toLowerCase().includes(query.toLowerCase())).slice(0,4);
  return <motion.div className="quick-search-backdrop" role="presentation" onMouseDown={(event)=>{if(event.target===event.currentTarget)onClose();}} initial={{opacity:0}} animate={{opacity:1}} exit={{opacity:0}}><motion.div className="quick-search-dialog" role="dialog" aria-modal="true" aria-label="Workspace search" initial={{opacity:0,y:-10,scale:.98}} animate={{opacity:1,y:0,scale:1}} exit={{opacity:0,y:-6,scale:.98}}><div className="quick-search-input"><Search size={18}/><input autoFocus value={query} onChange={(event)=>setQuery(event.target.value)} placeholder="Search workspace and saved scans"/><button onClick={onClose} aria-label="Close search"><X size={17}/></button></div><div className="quick-search-results">{matches.length>0&&<><div className="quick-search-label">WORKSPACE</div>{matches.map((item)=><button key={item} onClick={()=>onNavigate(item)}><span className="quick-search-icon"><LayoutDashboard size={15}/></span><span>{item==='New analysis'?'Start a new analysis':item==='Billing'?'Pricing and payments':item==='Admin command'?'Admin command center':item}</span><ArrowRight size={14}/></button>)}</>}{reportMatches.length>0&&<><div className="quick-search-label">SAVED ANALYSES</div>{reportMatches.map((item)=><button key={item.id} onClick={()=>onOpenReport(item)}><span className="quick-search-icon"><FileCheck2 size={15}/></span><span>{item.jobTitle??item.resume}<small>{item.company??item.resume}</small></span><b>{item.overallScore}</b></button>)}</>}{!matches.length&&!reportMatches.length&&<div className="quick-search-empty">No matching pages or saved analyses.</div>}</div><div className="quick-search-hint"><span>Navigate with search</span><kbd>ESC</kbd></div></motion.div></motion.div>;
}

function MobileBottomNav({page,onNavigate}:{page:Page;onNavigate:(page:Page)=>void}){
  const items:[Page,string,typeof LayoutDashboard][]=[['Overview','Overview',LayoutDashboard],['New analysis','Scan',Target],['Career suite','Tools',Sparkles],['Billing','Pricing',CreditCard],['Admin command','Console',ShieldCheck]];
  return <nav className="mobile-bottom-nav" aria-label="Workspace navigation">{items.map(([target,label,Icon])=><button key={target} className={page===target?'mobile-bottom-active':''} onClick={()=>onNavigate(target)} aria-current={page===target?'page':undefined}><Icon size={17}/><span>{label}</span></button>)}</nav>;
}

function PageHeading({ eyebrow, title, subtitle, action }: { eyebrow: string; title: React.ReactNode; subtitle: string; action?: React.ReactNode }) {
  return <div className="page-heading"><div><div className="eyebrow"><span />{eyebrow}</div><h1>{title}</h1><p>{subtitle}</p></div>{action}</div>;
}

function Vault({ reports, onOpen, onNew }: { reports: SavedAnalysis[]; onOpen: (report?: SavedAnalysis) => void; onNew: () => void }) {
  const average = reports.length ? Math.round(reports.reduce((sum, item) => sum + item.overallScore, 0) / reports.length) : 0;
  return <><PageHeading eyebrow="YOUR CAREER HISTORY" title={<>Every version, <em>in view.</em></>} subtitle="Track how your story improves, role by role." action={<button className="button button-primary" onClick={onNew}><Plus size={16} /> New analysis</button>} /><div className="vault-stats"><div><span>RESUME VERSIONS</span><b>{String(reports.length).padStart(2, '0')}</b></div><div><span>AVERAGE ATS SCORE</span><b>{reports.length ? average : '—'}<small>/100</small></b></div><div><span>BEST ATS SCORE</span><b className="gold-number">{reports.length ? Math.max(...reports.map((item) => item.overallScore)) : '—'}<small>/100</small></b></div></div><div className="panel vault-panel"><div className="panel-heading"><div><div className="section-kicker">SAVED REPORTS</div><h2>Your analysis history</h2></div><span className="select-pill">{reports.length} saved</span></div><div className="vault-table"><div className="vault-header"><span>RESUME & ROLE</span><span>DATE ANALYZED</span><span>ATS HEALTH</span><span>JOB MATCH</span><span>COMPANY</span><span /></div>{reports.map((item) => <button className="vault-row" onClick={() => onOpen(item)} key={item.id}><div className="vault-name"><div className="file-icon"><FileCheck2 size={16} /></div><span><b>{item.jobTitle ?? item.resume}</b><small>{item.resume}</small></span></div><span className="vault-date">{new Date(item.createdAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}</span><span className="vault-score"><b>{item.overallScore}</b><span className="tiny-meter"><i style={{ width: `${item.overallScore}%` }} /></span></span><span className="vault-match">{item.matchScore ?? '—'}<small>{item.matchScore == null ? '' : '/100'}</small></span><span className="vault-date">{item.company ?? '—'}</span><ChevronRight size={16} className="recent-chevron" /></button>)}{reports.length === 0 && <div className="overview-empty">No saved reports yet. Your analyses will be saved here.</div>}</div></div><div className="vault-tip"><div><Sparkles size={16} /><b>Your progress is worth keeping.</b><span>Each scan is saved so you can revisit the feedback and compare results.</span></div><button onClick={onNew}>Analyze a new version <ArrowRight size={14} /></button></div></>;
}

function Analysis(props: {
  file: File | null; jd: string; setJd: (value: string) => void;
  company: string; setCompany: (value: string) => void; jobTitle: string; setJobTitle: (value: string) => void;
  scanning: boolean; report: boolean; reportVersion: number; scanError: string;
  uploadRef: React.RefObject<HTMLInputElement>; dragging: boolean; setDragging: (value: boolean) => void;
  chooseFile: (file?: File) => void; runScan: () => void; notify: (message: string) => void;
}) {
  const { file, jd, setJd, company, setCompany, jobTitle, setJobTitle, scanning, report, reportVersion, scanError, uploadRef, dragging, setDragging, chooseFile, runScan, notify } = props;
  return <>
    <PageHeading eyebrow="MULTI-LEVEL RESUME AUDIT" title={<>A sharper story starts <em>here.</em></>} subtitle="Get a thoughtful read on your resume, then shape it for the role you want." action={<div className="private-label"><LockKeyhole size={13} /> PRIVATE WORKSPACE</div>} />
    {!report ? <div className="analysis-layout"><div className="panel upload-panel"><div className="form-step"><span className="step-number">01</span><div><h2>Start with your resume</h2><p>PDF or DOCX · up to 10 MB · your information stays private</p></div></div><input ref={uploadRef} type="file" accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document" hidden onChange={(e) => chooseFile(e.target.files?.[0])} /><button className={`dropzone ${dragging ? 'dropzone-active' : ''} ${file ? 'dropzone-has-file' : ''}`} onClick={() => uploadRef.current?.click()} onDragOver={(e) => { e.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={(e) => { e.preventDefault(); setDragging(false); chooseFile(e.dataTransfer.files[0]); }}><div className="upload-orb"><CloudUpload size={22} /></div>{file ? <><b>{file.name}</b><span>{(file.size / 1024 / 1024).toFixed(2)} MB · Ready to analyze</span><span className="change-file">Click to choose a different file</span></> : <><b>Drop your resume here</b><span>or <u>browse files</u> from your device</span><span className="format-note">PDF and DOCX files supported</span></>}</button><div className="form-step form-step-second"><span className="step-number">02</span><div><h2>Add the role context <i>optional</i></h2><p>Get a second, job-specific match score.</p></div></div><div className="field-grid"><label className="form-field"><span>COMPANY</span><input value={company} onChange={(e) => setCompany(e.target.value)} placeholder="e.g. Stripe" /></label><label className="form-field"><span>ROLE TITLE</span><input value={jobTitle} onChange={(e) => setJobTitle(e.target.value)} placeholder="e.g. Product Designer" /></label></div><label className="form-field jd-field"><span>JOB DESCRIPTION <i>OPTIONAL</i></span><textarea value={jd} onChange={(e) => setJd(e.target.value)} placeholder="Paste a job description to reveal how your experience maps to the role…" rows={5} /></label>{scanError && <div className="error-message">{scanError}</div>}<div className="submit-row"><div className="cost-note"><ShieldCheck size={14} /><span>Your resume is encrypted in transit</span></div><button className="button button-primary analyze-button" onClick={runScan} disabled={scanning}>{scanning ? <><span className="spinner" />Reading your resume…</> : <><Sparkles size={15} />Run full analysis <ArrowRight size={15} /></>}</button></div><div className="analysis-footnote">Your resume text is sent to the selected AI provider to create this report. See the privacy policy for details.</div></div><aside className="analysis-aside"><div className="aside-head"><span>THE MERIDIAN AUDIT</span><span>FIVE REVIEW DIMENSIONS</span></div><h3>Clarity for every<br /><em>next chapter.</em></h3><p>One careful analysis. A clearer picture of what’s working and where to go next.</p><div className="audit-level"><span>01</span><div><b>Universal health</b><small>Structure, language, and impact</small></div><Check size={15} /></div><div className="audit-level"><span>02</span><div><b>Role alignment</b><small>Skills, keywords, and fit</small></div><Check size={15} /></div><div className="audit-separator" /><div className="aside-stat-grid"><div><b>5</b><span>dimensions</span></div><div><b>25+</b><span>quality signals</span></div></div><div className="aside-glow" /></aside></div> : <ReportView key={reportVersion} file={file} notify={notify} />}
  </>;
}

const templateCards = [
  { name: 'The Meridian', type: 'EDITORIAL · SINGLE COLUMN', badge: 'MOST PARSEABLE', style: 'template-meridian' },
  { name: 'The Executive', type: 'LEADERSHIP · CLASSIC', badge: 'EXECUTIVE', style: 'template-executive' },
  { name: 'The Modernist', type: 'DESIGN · MINIMAL', badge: 'CREATIVE', style: 'template-modernist' },
  { name: 'The Specialist', type: 'TECH · SKILLS FORWARD', badge: 'TECHNICAL', style: 'template-specialist' },
  { name: 'The Graduate', type: 'EARLY CAREER · FOCUSED', badge: 'ENTRY LEVEL', style: 'template-graduate' },
  { name: 'The Original', type: 'YOUR FORMAT · PRESERVED', badge: 'LAYOUT LOCK', style: 'template-original' },
];
function Templates({ notify }: { notify: (message: string) => void }) {
  return <><PageHeading eyebrow="THE MERIDIAN COLLECTION" title={<>Make your story <em>read beautifully.</em></>} subtitle="Thoughtful, single-column layouts with the structure hiring systems can read." action={<div className="template-filter"><span>6 templates</span><button className="select-pill">All styles <ChevronDown size={13} /></button></div>} /><div className="template-note"><div><ShieldCheck size={17} /><span><b>Designed for humans. Structured for ATS.</b> Every template keeps your experience readable to hiring teams and parsing systems.</span></div><span className="template-note-check"><Check size={13} /> Parser-friendly</span></div><div className="template-grid">{templateCards.map((item, i) => <div className="template-card" key={item.name}><div className={`template-preview ${item.style}`}><div className="template-page"><div className="template-lines title-line" /><div className="template-lines meta-line" /><div className="template-lines section-line" /><div className="template-lines" /><div className="template-lines short" /><div className="template-lines section-line" /><div className="template-lines" /><div className="template-lines mid" /><div className="template-lines" /><div className="template-lines section-line" /><div className="template-lines short" /></div><span className="template-tag">{item.badge}</span><button className="template-view" onClick={() => notify(`${item.name} preview is ready.`)}>Preview <ArrowUpRight size={14} /></button></div><div className="template-meta"><div><b>{item.name}</b><span>{item.type}</span></div><button className={`template-select ${i === 0 ? 'template-selected' : ''}`} onClick={() => notify(`${item.name} selected. Add resume content to export.`)}>{i === 0 ? <Check size={14} /> : <Plus size={14} />}</button></div></div>)}</div><div className="template-bottom"><span><LockKeyhole size={13} /> Download your source unchanged; optimized exports use a clean ATS template.</span><button className="text-link" onClick={() => notify('The original file can be downloaded unchanged. Optimized exports use an ATS template.')}>Preserve my original layout <ArrowRight size={14} /></button></div></>;
}

export default App;
