import React from 'react';
import ReactDOM from 'react-dom/client';
import { GoogleOAuthProvider } from '@react-oauth/google';
import App from './App';
import './styles.css';
import './auth.css';
import './public.css';
import './overrides.css';
import './typography.css';
import './mobile.css';
import './redesign.css';
import './phase2.css';

const app = <React.StrictMode><App /></React.StrictMode>;
const googleClientId = import.meta.env.VITE_GOOGLE_CLIENT_ID;
ReactDOM.createRoot(document.getElementById('root')!).render(
  googleClientId ? <GoogleOAuthProvider clientId={googleClientId}>{app}</GoogleOAuthProvider> : app,
);
