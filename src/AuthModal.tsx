import { useState, type FormEvent } from 'react';
import { motion } from 'framer-motion';
import { GoogleLogin } from '@react-oauth/google';
import { ArrowRight, Eye, EyeOff, LockKeyhole, X } from 'lucide-react';

export type AuthMode = 'login' | 'admin-login' | 'register' | 'profile' | 'verify' | 'forgot' | 'reset';
export type SessionUser = { id: string; fullName: string; email: string; role: 'USER' | 'ADMIN'; status?: string; freezeReason?: string | null; scanCredits?: number };

export default function AuthModal({ mode, setMode, onAuthenticated }: { mode: AuthMode; setMode: (mode: AuthMode | null) => void; onAuthenticated: (user: SessionUser) => void }) {
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [code, setCode] = useState('');
  const [devOtp, setDevOtp] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [success, setSuccess] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const lightTheme = mode !== 'admin-login' && window.localStorage.getItem('meridian-theme') === 'light';

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); setError(''); setSuccess(''); setBusy(true);
    const form = Object.fromEntries(new FormData(event.currentTarget).entries());
    try {
      if (mode === 'register') {
        const response = await fetch('/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...form, experienceYears: Number(form.experienceYears), referralCode: new URLSearchParams(window.location.search).get('ref') ?? undefined }) });
        const data = await response.json(); if (!response.ok) throw new Error(data.error);
        setEmail(String(form.email)); setDevOtp(data.devOtp ?? ''); setMode('verify'); setSuccess(data.devOtp ? 'Development code shown below.' : 'Check your inbox for a six-digit code.');
      } else if (mode === 'profile') {
        const response = await fetch('/api/auth/profile', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ ...form, experienceYears: Number(form.experienceYears) }) });
        const data = await response.json(); if (!response.ok) throw new Error(data.error); onAuthenticated(data.user);
      } else if (mode === 'verify') {
        const response = await fetch('/api/auth/verify-email', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ email, code: form.code }) });
        const data = await response.json(); if (!response.ok) throw new Error(data.error); onAuthenticated(data.user);
      } else if (mode === 'forgot') {
        const response = await fetch('/api/auth/forgot-password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: form.email }) });
        const data = await response.json(); if (!response.ok) throw new Error(data.error);
        setEmail(String(form.email)); setDevOtp(data.devOtp ?? ''); setMode('reset'); setSuccess(data.devOtp ? 'Development code shown below.' : 'If the account exists, a reset code is on its way.');
      } else if (mode === 'reset') {
        const response = await fetch('/api/auth/reset-password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, code: form.code, password: form.password }) });
        const data = await response.json(); if (!response.ok) throw new Error(data.error); setSuccess(data.message); setMode('login');
      } else {
        const endpoint = mode === 'admin-login' ? '/api/auth/admin/login' : '/api/auth/login';
        const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify(form) });
        const data = await response.json(); if (!response.ok) throw new Error(data.error); onAuthenticated(data.user);
      }
    } catch (e) { setError(e instanceof Error ? e.message : 'Please try again.'); }
    finally { setBusy(false); }
  };

  const googleSignIn = async (credential?: string) => {
    if (!credential) return;
    setBusy(true); setError('');
    try {
      const response = await fetch('/api/auth/google', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ credential, referralCode: new URLSearchParams(window.location.search).get('ref') ?? undefined }) });
      const data = await response.json(); if (!response.ok) throw new Error(data.error);
      if (data.onboardingRequired) { setFullName(data.user.fullName); setEmail(data.user.email); setMode('profile'); setSuccess('Complete your contact and address details to continue.'); return; }
      onAuthenticated(data.user);
    } catch (e) { setError(e instanceof Error ? e.message : 'Google sign-in failed.'); }
    finally { setBusy(false); }
  };

  const titles: Record<AuthMode, [string, string]> = {
    login: ['Welcome back.', 'Sign in to continue to your workspace.'],
    'admin-login': ['Administrator sign in.', 'Use your administrator account to open the command center.'],
    register: ['Your next chapter.', 'Create your secure Meridian account.'],
    profile: ['Complete your profile.', 'Add the required details to finish setting up your Google account.'],
    verify: ['Check your inbox.', `Enter the six-digit code sent to ${email}.`],
    forgot: ['Reset your password.', 'We’ll send you a secure reset code.'],
    reset: ['Choose a new password.', `Enter the code sent to ${email}.`],
  };
  const passwordField = (name: string, label: string, autoComplete: string, minLength?: number) => <label className="auth-password-label">{label}<span className="auth-password-wrap"><input name={name} type={showPassword ? 'text' : 'password'} required minLength={minLength} autoComplete={autoComplete} placeholder={minLength ? 'At least 10 characters' : 'Your password'} /><button type="button" onClick={() => setShowPassword((value) => !value)} aria-label={showPassword ? 'Hide password' : 'Show password'} title={showPassword ? 'Hide password' : 'Show password'}>{showPassword ? <EyeOff size={17}/> : <Eye size={17}/>}</button></span></label>;

  return <motion.div className={`auth-backdrop ${lightTheme ? 'auth-backdrop-light' : ''}`} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onMouseDown={(e) => { if (e.target === e.currentTarget) setMode(null); }}>
    <motion.div className={`auth-modal ${mode === 'admin-login' ? 'admin-auth-modal' : ''} ${lightTheme ? 'auth-light' : ''}`} initial={{ opacity: 0, y: 14, scale: .98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 8 }}>
      <button className="auth-close" onClick={() => setMode(null)} aria-label="Close"><X size={17} /></button>
      <div className="auth-brand"><div className="brand-mark"><span>m</span><i /></div><span className="brand-name">meridian<span className="brand-dot">.</span></span></div>
      <div className="eyebrow auth-eyebrow"><span /> {mode === 'admin-login' ? 'MERIDIAN COMMAND CENTER · AUTHORIZED ACCESS' : 'SECURE CAREER WORKSPACE'}</div><h2>{titles[mode][0]}</h2><p className="auth-intro">{titles[mode][1]}</p>
      {mode === 'admin-login' && <div className="admin-auth-security"><LockKeyhole size={15}/><span><b>Administrator vault</b><small>Restricted access · protected session</small></span><i/></div>}
      <form onSubmit={submit} className="auth-form">
        {(mode === 'register' || mode === 'profile') && <>
          <div className="auth-two"><label>Full name<input name="fullName" required minLength={2} placeholder="Alex Morgan" defaultValue={mode === 'profile' ? fullName : undefined} onChange={(e) => setFullName(e.target.value)} /></label><label>Current role / status<input name="currentRole" required placeholder="Product designer" /></label></div>
          <div className="auth-two"><label>Target industry<input name="targetIndustry" required placeholder="Technology" /></label><label>Years of experience<input name="experienceYears" required type="number" min="0" max="60" step="0.5" placeholder="5" /></label></div>
          {mode === 'register' && <label>Email address<input name="email" type="email" required autoComplete="email" placeholder="you@example.com" onChange={(e) => setEmail(e.target.value)} /></label>}
          <div className="auth-two"><label>Phone number<input name="phone" required defaultValue="+91 " placeholder="+91 98765 43210" /></label><label>Street address<input name="street" required placeholder="Street and building" /></label></div>
          <div className="auth-three"><label>City<input name="city" required placeholder="City" /></label><label>State<input name="state" required placeholder="State" /></label><label>PIN code<input name="postalCode" required placeholder="PIN code" /></label></div>
          {mode === 'register' && passwordField('password', 'Password', 'new-password', 10)}
        </>}
        {(mode === 'login' || mode === 'admin-login' || mode === 'forgot') && <label>Email address<input name="email" type="email" required autoComplete="email" placeholder="you@example.com" onChange={(e) => setEmail(e.target.value)} /></label>}
        {(mode === 'login' || mode === 'admin-login') && passwordField('password', 'Password', 'current-password')}
        {mode === 'verify' && <><label>Six-digit verification code<input name="code" inputMode="numeric" maxLength={6} required value={code || devOtp} onChange={(e) => setCode(e.target.value)} placeholder="000000" /></label>{devOtp && <div className="dev-code">Development code: <b>{devOtp}</b></div>}</>}
        {mode === 'reset' && <><label>Six-digit reset code<input name="code" inputMode="numeric" maxLength={6} required value={code || devOtp} onChange={(e) => setCode(e.target.value)} placeholder="000000" /></label>{passwordField('password', 'New password', 'new-password', 10)}{devOtp && <div className="dev-code">Development code: <b>{devOtp}</b></div>}</>}
        {error && <div className="auth-error">{error}</div>}{success && <div className="auth-success">{success}</div>}
        <button className="button button-primary auth-submit" disabled={busy}>{busy && <span className="spinner" />}{mode === 'register' ? 'Create account' : mode === 'profile' ? 'Finish profile' : mode === 'verify' ? 'Verify email' : mode === 'forgot' ? 'Send reset code' : mode === 'reset' ? 'Update password' : mode === 'admin-login' ? 'Sign in to admin panel' : 'Sign in'}<ArrowRight size={14} /></button>
      </form>
      {import.meta.env.DEV && (mode === 'login' || mode === 'admin-login') && <div className="dev-code"><b>Demo accounts (development only)</b><br />User: test@gmail.com / 001<br />Admin: admin@gmail.com / 001</div>}
      {(mode === 'login' || mode === 'register') && import.meta.env.VITE_GOOGLE_CLIENT_ID && <><div className="auth-divider"><span />or continue with<span /></div><div className="google-login"><GoogleLogin onSuccess={(response) => googleSignIn(response.credential)} onError={() => setError('Google sign-in could not be completed.')} /></div></>}
      <div className="auth-links">{mode === 'login' && <><button onClick={() => setMode('forgot')}>Forgot password?</button><span>New to Meridian? <button onClick={() => setMode('register')}>Create an account</button></span><span>Administrator? <button onClick={() => setMode('admin-login')}>Admin sign in</button></span></>}{mode === 'admin-login' && <span>Looking for your resume workspace? <button onClick={() => setMode('login')}>User sign in</button></span>}{mode === 'register' && <span>Already have an account? <button onClick={() => setMode('login')}>Sign in</button></span>}{mode !== 'login' && mode !== 'admin-login' && mode !== 'register' && mode !== 'profile' && <button onClick={() => setMode('login')}>Back to sign in</button>}</div>
      <div className="auth-safe"><LockKeyhole size={11} /> {mode === 'admin-login' ? 'Administrator access is role-verified.' : 'Your session is protected with an HTTP-only cookie.'}</div>
    </motion.div>
  </motion.div>;
}
