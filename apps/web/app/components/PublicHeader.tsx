import Link from "next/link";
import { LandingCopyButton } from "./LandingCopyButton";
import { SquireMark } from "./SquireMark";
import styles from "./PublicHeader.module.css";

interface PublicHeaderProps {
  showInstallCommand?: boolean;
  embedded?: boolean;
}

export function PublicHeader({
  showInstallCommand = true,
  embedded = false,
}: PublicHeaderProps) {
  return (
    <header className={`${styles.header} ${embedded ? styles.embedded : ""}`} data-public-read>
      <Link className={styles.wordmark} href="/">
        <SquireMark size={24} />
        <span>trusty squire.</span>
      </Link>
      <p className={styles.tagline}>The browser runtime for unstoppable agents.</p>
      <div className={`${styles.actions} ${showInstallCommand ? "" : styles.actionsWithoutInstall}`}>
        <nav className={styles.nav} aria-label="Primary">
          <Link href="/services">Services</Link>
          <Link href="/guides">Guides</Link>
          <Link href="/start">Start</Link>
        </nav>
        {showInstallCommand && <LandingCopyButton ariaLabel="Copy install command" />}
      </div>
      <Link className={styles.signIn} href="/login">
        Sign in
      </Link>
    </header>
  );
}
