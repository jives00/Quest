-- Xbox games whose achievement rarity we've already tried to backfill. Kept in the DB (not
-- process memory) so an API restart doesn't re-fetch every title from OpenXBL's 150/hr quota —
-- Xbox 360 titles never carry rarity and would otherwise be retried after every restart.
CREATE TABLE IF NOT EXISTS xbox_rarity_tried (
  user_id INT NOT NULL,
  game_id INT NOT NULL,
  tried_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, game_id)
);
