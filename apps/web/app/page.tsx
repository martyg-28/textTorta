import { redirect } from 'next/navigation';
import { getViewer } from '../lib/viewer';

export const dynamic = 'force-dynamic';

const ERRORS: Readonly<Record<string, string>> = {
  signin_failed: 'Sign-in did not complete. Please try again.',
  signin_expired:
    'The sign-in attempt expired or was not started in this browser. Please try again.',
  provider_unavailable: 'The sign-in service is unavailable right now. Please try again shortly.',
  email_unsupported: 'Your email address cannot be used with TextTorta yet.',
};

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const viewer = await getViewer();
  if (viewer !== null) {
    redirect(viewer.memberships.length === 0 && !viewer.lostAccess ? '/onboarding' : '/team');
  }
  const { error } = await searchParams;
  const message = typeof error === 'string' ? ERRORS[error] : undefined;
  return (
    <main>
      <h1>TextTorta</h1>
      <p>Business messaging for agencies: contacts, screening, campaigns and a shared inbox.</p>
      {message === undefined ? null : (
        <p role="alert" className="error">
          {message}
        </p>
      )}
      <p>
        <a className="button" href="/api/auth/login">
          Sign in
        </a>
      </p>
    </main>
  );
}
