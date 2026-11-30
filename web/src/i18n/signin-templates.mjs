/* Sign-in sheet copy (web/src/client/signin.ts), es/en, baked as I18N_SIGNIN by layouts/Plan.astro. Plain text
 * (escaped when rendered). The sign-out button and the "signed in as" line live in the profile sheet
 * (profile-templates.mjs `account`). Neutral Spanish. */
export const en = {
  title: 'Sign in',
  intro: 'Sign in to see and save your data.',
  username: 'Username',
  password: 'Password',
  show: 'Show',
  hide: 'Hide',
  submit: 'Sign in',
  help: 'Accounts are created by whoever runs this server. Ask them for a new password if you forget yours.',
  busy: 'Signing in…',
  errors: {
    invalid_credentials: 'Wrong username or password.',
    rate_limited: 'Too many attempts. Wait a few minutes and try again.',
    offline: 'The server did not answer. Check your connection and try again.',
    generic: 'Could not sign in. Try again in a moment.',
  },
};

export const es = {
  title: 'Iniciar sesión',
  intro: 'Inicia sesión para ver y guardar tus datos.',
  username: 'Usuario',
  password: 'Contraseña',
  show: 'Mostrar',
  hide: 'Ocultar',
  submit: 'Entrar',
  help: 'Las cuentas las crea quien administra este servidor. Pídele una contraseña nueva si olvidas la tuya.',
  busy: 'Entrando…',
  errors: {
    invalid_credentials: 'Usuario o contraseña incorrectos.',
    rate_limited: 'Demasiados intentos. Espera unos minutos y vuelve a probar.',
    offline: 'El servidor no responde. Revisa tu conexión y vuelve a probar.',
    generic: 'No se pudo iniciar sesión. Inténtalo de nuevo en un momento.',
  },
};
