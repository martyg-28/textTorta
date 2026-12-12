import { SignOutButton } from './_components/SignOutButton';

export default function Forbidden() {
  return (
    <main>
      <h1>You do not have access to this agency</h1>
      <p>
        Your membership was removed, or you were never a member. Ask an owner or admin to invite you
        again, or create an agency of your own.
      </p>
      <p className="actions">
        <a className="button" href="/onboarding">
          Create an agency
        </a>
        <SignOutButton />
      </p>
    </main>
  );
}
