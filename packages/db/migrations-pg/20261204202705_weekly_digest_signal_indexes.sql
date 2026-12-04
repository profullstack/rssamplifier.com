-- The digest filters each real activity source to a seven-day window. These
-- leading timestamp indexes keep that weekly read bounded as the directory
-- grows; concurrent builds avoid blocking feed, follow, reaction or comment
-- writes while production applies the migration on startup.
create index concurrently if not exists follows_created_idx
  on follows (created_at);

create index concurrently if not exists post_reactions_digest_updated_idx
  on post_reactions (updated_at)
  where liked = 1 or vote > 0;

create index concurrently if not exists comments_digest_created_idx
  on comments (created_at)
  where deleted_at is null;
