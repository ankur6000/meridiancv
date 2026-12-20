import { useRef, type ReactNode, type PointerEvent } from 'react';
import { motion, useReducedMotion } from 'framer-motion';

export default function MultiGlowCard({ children, className = '', lift = true }: { children: ReactNode; className?: string; lift?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const reducedMotion = useReducedMotion();
  const trackSpotlight = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch' || !ref.current) return;
    const bounds = ref.current.getBoundingClientRect();
    ref.current.style.setProperty('--spot-x', `${event.clientX - bounds.left}px`);
    ref.current.style.setProperty('--spot-y', `${event.clientY - bounds.top}px`);
  };
  return <motion.div ref={ref} className={`multi-glow-card ${className}`} onPointerMove={trackSpotlight} whileHover={lift && !reducedMotion ? { y: -3, transition: { type: 'spring', stiffness: 320, damping: 24 } } : undefined}>{children}</motion.div>;
}
