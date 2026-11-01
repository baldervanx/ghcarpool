-- CreateTable
CREATE TABLE "CatalogVersion" (
    "key" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CatalogVersion_pkey" PRIMARY KEY ("key")
);

INSERT INTO "CatalogVersion" ("key") VALUES ('users'), ('cars'), ('destinations'), ('settings');

-- Bumpar versionen för en katalog. Körs som trigger med katalognyckel som argument.
CREATE OR REPLACE FUNCTION bump_catalog_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE "CatalogVersion"
    SET "version" = "version" + 1, "updatedAt" = CURRENT_TIMESTAMP
    WHERE "key" = TG_ARGV[0];
    RETURN NULL;
END;
$$;

-- Destination: insert/delete och ändring av synliga fält
CREATE TRIGGER catalog_destination_insdel AFTER INSERT OR DELETE ON "Destination"
    FOR EACH ROW EXECUTE FUNCTION bump_catalog_version('destinations');
CREATE TRIGGER catalog_destination_upd AFTER UPDATE ON "Destination"
    FOR EACH ROW
    WHEN ((OLD."name", OLD."shortName", OLD."distance", OLD."temporary")
          IS DISTINCT FROM (NEW."name", NEW."shortName", NEW."distance", NEW."temporary"))
    EXECUTE FUNCTION bump_catalog_version('destinations');

-- Car: Trip/booking-skrivningar bumpar Car.version men ändrar inte katalogen,
-- därför triggas bara på katalogfälten.
CREATE TRIGGER catalog_car_insdel AFTER INSERT OR DELETE ON "Car"
    FOR EACH ROW EXECUTE FUNCTION bump_catalog_version('cars');
CREATE TRIGGER catalog_car_upd AFTER UPDATE ON "Car"
    FOR EACH ROW
    WHEN ((OLD."name", OLD."range", OLD."active", OLD."order", OLD."hasLog")
          IS DISTINCT FROM (NEW."name", NEW."range", NEW."active", NEW."order", NEW."hasLog"))
    EXECUTE FUNCTION bump_catalog_version('cars');

-- User: lösenordsbyte ska inte invalidera katalogen
CREATE TRIGGER catalog_user_insdel AFTER INSERT OR DELETE ON "User"
    FOR EACH ROW EXECUTE FUNCTION bump_catalog_version('users');
CREATE TRIGGER catalog_user_upd AFTER UPDATE ON "User"
    FOR EACH ROW
    WHEN ((OLD."name", OLD."email", OLD."isAdmin", OLD."shortName", OLD."commentMandatory", OLD."active")
          IS DISTINCT FROM (NEW."name", NEW."email", NEW."isAdmin", NEW."shortName", NEW."commentMandatory", NEW."active"))
    EXECUTE FUNCTION bump_catalog_version('users');

-- Settings
CREATE TRIGGER catalog_settings_insdel AFTER INSERT OR DELETE ON "Settings"
    FOR EACH ROW EXECUTE FUNCTION bump_catalog_version('settings');
CREATE TRIGGER catalog_settings_upd AFTER UPDATE ON "Settings"
    FOR EACH ROW
    WHEN ((OLD."costPerKm", OLD."extra", OLD."timezone") IS DISTINCT FROM (NEW."costPerKm", NEW."extra", NEW."timezone"))
    EXECUTE FUNCTION bump_catalog_version('settings');
