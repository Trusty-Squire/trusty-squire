import Link from "next/link";
import { MarketingNav, MarketingFooter } from "../components/MarketingChrome";
import { publicMetadata } from "../lib/public-metadata";
import { POSTS } from "./posts";

export const metadata = publicMetadata(
  "Blog",
  "Notes from building Trusty Squire: website signup automation, coding agents, credential safety, and the work behind authenticated setup.",
  "/blog",
);

export default function BlogIndex() {
  return (
    <main>
      <MarketingNav />

      <section className="blog-list">
        <h1>Blog</h1>
        <p className="lead">
          Notes from building Trusty Squire — anti-bot, vaults, and how secrets
          should work in an agent world.
        </p>
        <div className="post-rows">
          {POSTS.map((p) => (
            <Link key={p.slug} className="post-row" href={`/blog/${p.slug}`}>
              <time className="r-date" dateTime={p.iso}>
                {p.date}
              </time>
              <span className="r-title">{p.title}</span>
              <span className="r-desc">{p.description}</span>
            </Link>
          ))}
        </div>
      </section>

      <MarketingFooter />
    </main>
  );
}
