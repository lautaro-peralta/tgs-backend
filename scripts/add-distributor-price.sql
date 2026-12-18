-- Lets each distributor set their own price for a product. Empty means the price of the product.
-- Run it before deploying the code that reads it; the previous code ignores the column.
ALTER TABLE distributors_products ADD COLUMN IF NOT EXISTS price numeric(12, 2);
