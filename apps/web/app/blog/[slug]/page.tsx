import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { JsonLd } from "../../components/JsonLd";
import { MarketingNav, MarketingFooter } from "../../components/MarketingChrome";
import { articleMetadata } from "../../lib/public-metadata";
import { articleJsonLd, breadcrumbJsonLd } from "../../lib/structured-data";
import { POSTS, getPost } from "../posts";

export function generateStaticParams() {
  return POSTS.map((p) => ({ slug: p.slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const post = getPost(slug);
  if (post === undefined) return { title: "Not found" };
  return articleMetadata(
    post.title,
    post.description,
    `/blog/${post.slug}`,
    post.iso,
    post.modifiedIso,
  );
}

export default async function PostPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const post = getPost(slug);
  if (post === undefined) notFound();
  const { Body } = post;

  return (
    <main>
      <JsonLd
        data={articleJsonLd({
          title: post.title,
          description: post.description,
          path: `/blog/${post.slug}`,
          datePublished: post.iso,
          dateModified: post.modifiedIso ?? post.iso,
        })}
      />
      <JsonLd
        data={breadcrumbJsonLd([
          { name: "Home", path: "/" },
          { name: "Blog", path: "/blog" },
          { name: post.title, path: `/blog/${post.slug}` },
        ])}
      />
      <MarketingNav />

      <article className="post">
        <Link className="post-back" href="/blog">
          ← Blog
        </Link>
        <h1>{post.title}</h1>
        <p className="post-meta">
          <time dateTime={post.iso}>{post.date}</time>
        </p>
        <Body />
      </article>

      <MarketingFooter />
    </main>
  );
}
