ALTER TABLE challenge
  ADD COLUMN target_snapshot jsonb,
  ADD COLUMN author_won boolean,
  ADD COLUMN author_attempts smallint,
  ADD CONSTRAINT challenge_author_result_check CHECK (
    (author_won IS NULL AND author_attempts IS NULL) OR
    (author_won IS NOT NULL AND author_attempts IS NOT NULL AND
      author_attempts BETWEEN 1 AND 8 AND (author_won OR author_attempts = 8))
  );
