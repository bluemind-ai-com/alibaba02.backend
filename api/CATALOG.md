# Central catalog

Migration `016_catalog_management.sql` extends the existing PostgreSQL catalog. On a database with no operational products, it now seeds only the 70 approved base products. Migration `017_remove_test_catalog.sql` removes 29 previously seeded test products and unapproved optional extras/drinks. It keeps an empty `Erbjudanden` category and creates no active offers. Existing order snapshot names and prices remain unchanged; references to deleted catalog rows become null.

## Reconciliation before production

The production operational catalog returned zero products before this change. Restaurant and kiosk instead carried local menu data. Their previous 84-item preview catalog differs substantially from the approved list: notably chicken and beef shawarma, kebab, falafel, pizza names/prices/order, grill dishes, manakish, fried chicken, grilled chicken, and mandi. Stable IDs are created from category and item key; no prior operational product IDs need replacement. Existing order IDs and numbers are untouched. The previous five preview-only offer cards are not seeded as active offers because no offer is approved.

`catalog-seed.js` is the authoritative seed for the 70 prices supplied by the owner. It expresses each chicken/beef Arabisk shawarma as one product with required Vanlig/XL size options. Grill dishes and grilled chicken retain the stated included side choice. Mandi additions have no approved prices and are not sold as selectable extras. No generic priced extras or drinks are seeded. A manager can subsequently edit products without modifying this seed or redeploying, because seeding only occurs when the operational product table is empty.

## API

- `GET /api/v1/menu/catalog`: public visible catalog, ordered by category/product position.
- `POST /api/v1/menu/quote`: server-priced items with required options checked; requires an allowed Origin and JSON body.
- `GET /api/v1/admin/catalog`: full catalog for authenticated managers.
- `GET /api/v1/admin/catalog/audit`: latest 200 catalog changes with actor and before/after values, managers only.
- `POST /api/v1/admin/catalog/{categories|products|groups|options}`: add an item, managers only.
- `PUT /api/v1/admin/catalog/{categories|products|groups|options}/:id`: edit item, managers only.

The admin API accepts integer `priceOre` values, so 125 SEK is `12500`. Product `imageUrl` is an HTTPS URL; binary image upload is not implemented. Future BlueMind Workspace must use an authenticated manager account and an exact allowed Origin (`WORKSPACE_ORIGIN`) rather than a public client secret. No Workspace frontend is part of this change.

`catalog_offers` and `catalog_offer_products` prepare separate timed discounts without changing base prices. There are no offer-management routes or live discounts yet, pending approved offer rules and dates. Order creation already stores product/option names and prices as immutable snapshots and calculates prices on the server.
