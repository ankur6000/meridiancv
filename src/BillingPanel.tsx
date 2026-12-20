import { useEffect, useState } from 'react';
import { ArrowRight, Check, LockKeyhole, Plus, ShieldCheck, Sparkles, X } from 'lucide-react';
import type { SessionUser } from './AuthModal';

type Pricing = { amount: number; amountPaise?: number; description: string };
type Discount = { code: string; discountPaise: number; payablePaise: number };
type BillingItem = {clientTxnId:string;sabpaisaTxnId:string|null;baseAmountPaise:number;discountPaise:number;paidAmountPaise:number;paymentMode:string|null;status:string;description:string;createdAt:string;receiptUrl:string|null};

export default function BillingPanel({ notify, user, onSignIn, onProfile, onRefresh }: { notify: (message: string) => void; user: SessionUser | null; onSignIn: () => void; onProfile: () => void; onRefresh: () => void }) {
  const [pricing, setPricing] = useState<Pricing | null>(null);
  const [checkout, setCheckout] = useState(false);
  const [promoCode, setPromoCode] = useState('');
  const [discount, setDiscount] = useState<Discount | null>(null);
  const [promoError, setPromoError] = useState('');
  const [checkoutError, setCheckoutError] = useState('');
  const [busy, setBusy] = useState('');
  const [billing,setBilling]=useState({billingName:user?.fullName??'',billingAddress:'',gstin:''});
  const [transactions,setTransactions]=useState<BillingItem[]>([]);
  useEffect(() => {
    const refresh = () => fetch('/api/public/pricing').then((r) => r.json()).then(setPricing).catch(() => undefined);
    refresh(); const timer = window.setInterval(refresh, 20_000); return () => window.clearInterval(timer);
  }, []);
  useEffect(()=>{if(!user)return;Promise.all([fetch('/api/phase2/billing-profile',{credentials:'include'}).then(r=>r.json()),fetch('/api/payments/sabpaisa/mine',{credentials:'include'}).then(r=>r.json())]).then(([profile,payments])=>{if(profile.profile)setBilling({billingName:profile.profile.billingName,billingAddress:profile.profile.billingAddress,gstin:profile.profile.gstin??''});setTransactions(Array.isArray(payments.payments)?payments.payments:[]);}).catch(()=>undefined);},[user?.id]);
  const basePaise = pricing?.amountPaise ?? Math.round((pricing?.amount ?? 5) * 100);
  const payablePaise = discount?.payablePaise ?? basePaise;
  const format = (paise: number) => `₹${(paise / 100).toFixed(2)}`;
  const validatePromo = async () => {
    if (!user) { onSignIn(); return; }
    setBusy('promo'); setPromoError(''); setDiscount(null);
    try {
      const response = await fetch('/api/payments/sabpaisa/promo/validate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ code: promoCode }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'Promo code could not be applied.');
      setDiscount({ code: data.code, discountPaise: data.discountPaise, payablePaise: data.payablePaise });
    } catch (error) { setPromoError(error instanceof Error ? error.message : 'Promo code could not be applied.'); }
    finally { setBusy(''); }
  };
  const beginCheckout = async () => {
    if (!user) { onSignIn(); return; }
    setBusy('checkout'); setCheckoutError('');
    try {
      const response = await fetch('/api/payments/sabpaisa/initiate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify(discount ? { promoCode: discount.code } : {}) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'Checkout could not be started.');
      if (data.free) { setCheckout(false); onRefresh(); notify('Your complimentary analysis credit is ready.'); return; }
      if (!data.checkoutUrl) throw new Error('The payment service did not return a checkout link. Please try again.');
      window.location.assign(data.checkoutUrl);
    } catch (error) { setCheckoutError(error instanceof Error ? error.message : 'Checkout could not be started.'); }
    finally { setBusy(''); }
  };
  const saveBilling=async()=>{setBusy('billing');setCheckoutError('');try{const response=await fetch('/api/phase2/billing-profile',{method:'PUT',headers:{'Content-Type':'application/json'},credentials:'include',body:JSON.stringify(billing)});const data=await response.json();if(!response.ok)throw new Error(data.error??'Billing details could not be saved.');setBilling({billingName:data.profile.billingName,billingAddress:data.profile.billingAddress,gstin:data.profile.gstin??''});notify('Billing details saved for future receipts.');}catch(error){setCheckoutError(error instanceof Error?error.message:'Billing details could not be saved.');}finally{setBusy('');}};
  return <>
    <div className="page-heading"><div><div className="eyebrow"><span />PRICING & CREDITS</div><h1>Clear pricing. <em>Pay as you go.</em></h1><p>One-time price per additional resume analysis credit. No subscription.</p></div></div>
    <div className="billing-grid"><div className="panel current-plan"><div className="current-plan-head"><div><div className="section-kicker">YOUR AVAILABLE BALANCE</div><h2>Analysis credits</h2></div><span className="plan-active"><i /> READY</span></div><p>Use a credit for a complete resume review with your latest career context.</p><div className="plan-divider" /><div className="usage-line"><span>Credits available</span><b>{user?.scanCredits ?? 0}</b></div><div className="usage-progress"><i style={{ width: `${Math.min(100, ((user?.scanCredits ?? 0) / 3) * 100)}%` }} /></div><div className="plan-includes"><span><Check size={14} /> Universal ATS health review</span><span><Check size={14} /> Job-specific match when you add a JD</span><span><Check size={14} /> Saved report and resume history</span><span><Check size={14} /> Source document download</span></div><button className="button button-quiet wide-button" onClick={() => notify(`${user?.scanCredits ?? 0} analysis credits available.`)}>Credit balance <Check size={15} /></button></div>
      <div className="paid-plan"><div className="paid-plan-shine" /><div className="popular-badge"><Sparkles size={12} /> FLEXIBLE CREDIT</div><div className="section-kicker">ONE DEEPER LOOK</div><h2>One analysis credit</h2><p>One-time payment. No recurring charge.</p><div className="price-line"><span>₹</span><b>{Number(pricing?.amount ?? 5).toFixed(2)}</b><small>per analysis</small></div><div className="price-description">{pricing?.description ?? 'A complete AI ATS deep audit and job match.'}</div><div className="paid-divider" /><div className="plan-includes paid-includes"><span><Check size={14} /> Full multi-level resume audit</span><span><Check size={14} /> Role-specific match breakdown</span><span><Check size={14} /> Prioritized recommendations</span><span><Check size={14} /> Secure online checkout</span></div><button className="button button-primary wide-button" onClick={() => { if (!user) onSignIn(); else { setCheckout(true); setCheckoutError(''); } }}>{user ? 'Buy one analysis credit' : 'Sign in to continue'} <ArrowRight size={15} /></button><div className="secure-payment"><LockKeyhole size={12} /> Any applicable taxes are shown at checkout.</div></div>
    </div>{user&&<div className="panel p2-billing-vault"><div className="section-kicker">BILLING & RECEIPT VAULT</div><h2>Billing details for your receipts</h2><div className="p2-billing-grid"><label>Billing name<input value={billing.billingName} onChange={e=>setBilling({...billing,billingName:e.target.value})}/></label><label>GSTIN · optional<input value={billing.gstin} maxLength={15} onChange={e=>setBilling({...billing,gstin:e.target.value.toUpperCase()})} placeholder="15-character GSTIN"/></label><label className="billing-address-field">Billing address<textarea value={billing.billingAddress} onChange={e=>setBilling({...billing,billingAddress:e.target.value})} rows={3}/></label><button className="button button-quiet" disabled={busy==='billing'} onClick={saveBilling}>{busy==='billing'?<><span className="spinner"/>Saving…</>:<>Save billing details <Check size={14}/></>}</button></div>{checkoutError&&<div className="checkout-error-box"><p>{checkoutError}</p></div>}<div className="p2-receipts-heading"><h3>Payment history</h3><span>{transactions.length} records</span></div>{transactions.map(item=><div className="p2-receipt-row" key={item.clientTxnId}><div><b>{item.description}</b><small>{new Date(item.createdAt).toLocaleString('en-IN')} · {item.clientTxnId}</small></div><span className={`p2-ticket-status status-${item.status.toLowerCase()}`}>{item.status}</span><b>₹{(item.paidAmountPaise/100).toFixed(2)}</b>{item.receiptUrl?<a href={item.receiptUrl}><ArrowRight size={13}/>Receipt PDF</a>:<span className="muted-caption">Not available</span>}</div>)}{!transactions.length&&<div className="p2-empty">Successful payments and downloadable receipts will appear here.</div>}</div>}
    <div className="billing-assurance"><ShieldCheck size={16} /><span><b>Clear pricing, always.</b> The amount and any promo discount are shown before you continue to payment.</span><button onClick={() => notify('Contact upadhyayankur303@gmail.com for billing support.')}>Billing questions? <ArrowRight size={13} /></button></div>
    {checkout && <div className="checkout-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setCheckout(false); }}><section className="checkout-modal" role="dialog" aria-modal="true" aria-labelledby="checkout-title"><div className="checkout-top"><div><div className="section-kicker">SECURE ONE-TIME PAYMENT</div><h2 id="checkout-title">Review your order</h2></div><button className="checkout-close" aria-label="Close checkout" onClick={() => setCheckout(false)}><X size={17} /></button></div><p className="checkout-description">{pricing?.description ?? 'Complete AI ATS deep audit and resume analysis credit.'}</p><div className="checkout-promo"><label htmlFor="promo-code">PROMO CODE</label><div><input id="promo-code" value={promoCode} onChange={(event) => { setPromoCode(event.target.value.toUpperCase()); setDiscount(null); setPromoError(''); }} placeholder="Enter a code" maxLength={32} /><button onClick={validatePromo} disabled={busy !== '' || promoCode.trim().length < 2}>{busy === 'promo' ? 'Checking…' : 'Apply'}</button></div>{promoError && <small className="checkout-error">{promoError}</small>}{discount && <small className="checkout-success"><Check size={12} /> {discount.code} applied — {format(discount.discountPaise)} off</small>}</div><div className="checkout-lines"><div><span>Base charge</span><b>{format(basePaise)}</b></div>{discount && <div><span>Promo discount</span><b className="checkout-discount">−{format(discount.discountPaise)}</b></div>}<div className="checkout-total"><span>Payable now</span><b>{format(payablePaise)}</b></div></div>{checkoutError && <div className="checkout-error-box"><p>{checkoutError}</p>{checkoutError.includes('mobile number') && <button onClick={onProfile}>Complete your profile <ArrowRight size={13} /></button>}</div>}<button className="button button-primary checkout-pay" onClick={beginCheckout} disabled={busy !== ''}>{busy === 'checkout' ? <><span className="spinner" />Preparing checkout…</> : payablePaise === 0 ? <>Apply complimentary credit <Plus size={15} /></> : <>Pay now <ArrowRight size={15} /></>}</button><div className="checkout-secure"><LockKeyhole size={12} /> Payment is verified server-side before credits are added.</div></section></div>}
  </>;
}
