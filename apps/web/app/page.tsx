import { redirect } from 'next/navigation';
import { getViewer } from '../lib/viewer';
import { Logo } from './_components/Logo';
import { archivo, silkscreen } from './fonts';
import styles from './landing.module.css';

export const dynamic = 'force-dynamic';

const SAMPLE_MESSAGE =
  "Hi Maria, it's Dana at Sunrise Health Insurance. Open enrollment ends soon. Want a free quote? Reply YES, or STOP to opt out.";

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
  const message =
    typeof error === 'string' && Object.hasOwn(ERRORS, error) ? ERRORS[error] : undefined;
  return (
    <div className={`${archivo.variable} ${silkscreen.variable} ${styles.landing}`}>
      <header>
        <div className={styles.strip}>
          <div className={styles.stripInner}>
            Sending is switched off until your number and use case are approved
          </div>
        </div>
        <div className={styles.top}>
          <Logo className={styles.brand} />
          <nav className={styles.links} aria-label="Main">
            <a href="#how">How it works</a>
            <a href="#costs">What it costs</a>
            <a className={styles.button} href="/api/auth/login">
              Sign in
            </a>
          </nav>
        </div>
      </header>
      <main className={styles.main}>
        <div className={styles.hero}>
          <div className={styles.heroText}>
            {message === undefined ? null : (
              <p role="alert" className={styles.error}>
                {message}
              </p>
            )}
            <h1 className={styles.headline}>Text your whole list before lunch.</h1>
            <p className={styles.lede}>
              TextTorta is for health insurance agencies in enrollment season. It will send the
              texts, skip everyone you&apos;re not allowed to text, and hand the replies to your
              agents.
            </p>
            <div className={styles.actions}>
              <a className={`${styles.button} ${styles.large}`} href="/api/auth/login">
                Start an agency
              </a>
              <a className={styles.textLink} href="#how">
                See a campaign, start to finish
              </a>
            </div>
            <p className={styles.status}>
              The shared inbox is built; live sending is pending provider approval. List upload,
              screening and campaigns are still in development. Live messaging is off.
            </p>
          </div>
          <figure className={styles.figure}>
            <div className={styles.phone}>
              <div className={styles.ear} aria-hidden="true" />
              <div className={styles.lcd}>
                <p className={styles.lcdHead} aria-hidden="true">
                  <span>To: 4,812 people</span>
                  <span>10:00</span>
                </p>
                <p className={styles.lcdBody}>{SAMPLE_MESSAGE}</p>
                <p className={styles.lcdFoot} aria-hidden="true">
                  <span>Options</span>
                  <span>{SAMPLE_MESSAGE.length}/1</span>
                  <span>Send</span>
                </p>
              </div>
              <div className={styles.keys} aria-hidden="true">
                <span>1</span>
                <span>2 abc</span>
                <span>3 def</span>
              </div>
            </div>
            <figcaption className={styles.caption}>Example message</figcaption>
          </figure>
        </div>

        <section id="how" className={styles.how} aria-labelledby="how-label">
          <h2 id="how-label" className={styles.label}>
            How it will work — in development
          </h2>
          <ol className={styles.steps} role="list">
            <li>
              <span className={styles.num} aria-hidden="true">
                01
              </span>
              <h3>Bring your list</h3>
              <p>Upload a spreadsheet. Duplicates and bad numbers come out on the way in.</p>
            </li>
            <li>
              <span className={styles.num} aria-hidden="true">
                02
              </span>
              <h3>We cross people off</h3>
              <p>Do Not Call, landlines, past opt-outs, states you aren&apos;t licensed in.</p>
            </li>
            <li>
              <span className={styles.num} aria-hidden="true">
                03
              </span>
              <h3>It goes out in daylight</h3>
              <p>Paced through the day, in each person&apos;s own time zone. Never at 6am.</p>
            </li>
            <li>
              <span className={styles.num} aria-hidden="true">
                04
              </span>
              <h3>Agents get the yeses</h3>
              <p>Replies land in one inbox. STOP is handled before anyone has to read it.</p>
            </li>
          </ol>
        </section>

        <section id="costs" className={styles.costs} aria-labelledby="costs-label">
          <h2 id="costs-label" className={styles.costsHead}>
            What it costs
          </h2>
          <p className={styles.label}>Planned — not priced yet</p>
          <p className={styles.costsText}>
            Pricing is not set. The usage ledger is built: it records each message cost the SMS
            provider reports. Nothing is billed, and live sending is pending provider approval.
          </p>
        </section>
      </main>
    </div>
  );
}
