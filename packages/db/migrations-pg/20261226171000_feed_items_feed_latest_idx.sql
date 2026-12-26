-- "The newest posts of this feed", in the order the query asks for it.
--
-- feed_items_feed_pub_idx sorts nulls first (the default for desc), while the
-- query sorts them last, so it could not be used for the order and every call
-- read and sorted the whole feed: 25 hours of database time in 40.
--
-- On the live database it was built beforehand with `concurrently`, so this
-- finds it there and does nothing.
create index if not exists feed_items_feed_latest_idx
  on feed_items (feed_id, published_at desc nulls last, created_at desc);
