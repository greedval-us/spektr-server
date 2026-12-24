-- Independent of the contiguous history cursor. An interrupted reverse read
-- still owes the exclusive interval (recent_floor, recent_before).
ALTER TABLE telegram_discussion_cursors
    ADD COLUMN recent_floor integer NOT NULL DEFAULT 0,
    ADD COLUMN recent_top integer NOT NULL DEFAULT 0,
    ADD COLUMN recent_before integer NOT NULL DEFAULT 0,
    ADD CHECK (recent_floor >= 0 AND recent_top >= recent_floor AND
      ((recent_before = 0 AND recent_floor = recent_top) OR
       (recent_before > recent_floor AND recent_before <= recent_top)));
