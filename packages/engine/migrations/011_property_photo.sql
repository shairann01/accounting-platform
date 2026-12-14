-- The listing's cover photo from Guesty (a public listing image, not guest data), shown in the app.
ALTER TABLE property ADD COLUMN IF NOT EXISTS photo_url text;
