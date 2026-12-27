CREATE TABLE unlimited_round (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  visitor_id uuid NOT NULL,
  pack text NOT NULL CHECK (pack <> 'popular'),
  difficulty text NOT NULL CHECK (difficulty IN ('easy', 'normal', 'hard')),
  movie_ids text[] NOT NULL CHECK (cardinality(movie_ids) > 0),
  is_current boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX unlimited_round_current_idx
  ON unlimited_round(visitor_id, pack, difficulty) WHERE is_current;

ALTER TABLE game_session
  ADD COLUMN round_id uuid REFERENCES unlimited_round,
  ADD COLUMN round_position integer,
  ADD CONSTRAINT game_session_round_check CHECK (
    (round_id IS NULL AND round_position IS NULL) OR
    (mode = 'unlimited' AND round_id IS NOT NULL AND round_position IS NOT NULL AND round_position > 0)
  );
CREATE UNIQUE INDEX round_position_idx ON game_session(round_id, round_position) WHERE round_id IS NOT NULL;
CREATE UNIQUE INDEX round_movie_idx ON game_session(round_id, target_id) WHERE round_id IS NOT NULL;
CREATE UNIQUE INDEX round_playing_idx ON game_session(round_id) WHERE round_id IS NOT NULL AND status = 'playing';
