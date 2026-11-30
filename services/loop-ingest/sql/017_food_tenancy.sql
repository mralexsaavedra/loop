-- Tenancy, part 2 (OPTIONAL `food` group, after 006 + 014): products, recipes and log entries belong to one user
-- (a product is not shared between people). Same pattern as 016: user_id added with DEFAULT 1 (existing rows
-- belong to user 1), default dropped at once; the barcode and request-id unique indexes become per user.
ALTER TABLE food_product ADD COLUMN user_id BIGINT NOT NULL DEFAULT 1 REFERENCES app_user (id);
ALTER TABLE food_product ALTER COLUMN user_id DROP DEFAULT;
DROP INDEX food_product_barcode_uq;
-- a barcode is unique among a user's ACTIVE products (an archived one may be re-added; another user may have it too)
CREATE UNIQUE INDEX food_product_user_barcode_uq ON food_product (user_id, barcode) WHERE barcode IS NOT NULL AND NOT archived;

ALTER TABLE food_recipe ADD COLUMN user_id BIGINT NOT NULL DEFAULT 1 REFERENCES app_user (id);
ALTER TABLE food_recipe ALTER COLUMN user_id DROP DEFAULT;
CREATE INDEX food_recipe_user_idx ON food_recipe (user_id);

ALTER TABLE food_log ADD COLUMN user_id BIGINT NOT NULL DEFAULT 1 REFERENCES app_user (id);
ALTER TABLE food_log ALTER COLUMN user_id DROP DEFAULT;
DROP INDEX food_log_date_idx;
CREATE INDEX food_log_date_idx ON food_log (user_id, date);
DROP INDEX food_log_request_uq;
-- the page's per-add id: a retry of the same add finds this user's row (two users may send the same id)
CREATE UNIQUE INDEX food_log_user_request_uq ON food_log (user_id, request_id) WHERE request_id IS NOT NULL;
