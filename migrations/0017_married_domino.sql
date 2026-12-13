CREATE INDEX `product_status_idx` ON `product` (`status`);--> statement-breakpoint
CREATE INDEX `variant_product_idx` ON `variant` (`product_id`);--> statement-breakpoint
CREATE INDEX `metafield_owner_idx` ON `metafield` (`owner_id`);--> statement-breakpoint
CREATE INDEX `metafield_lookup_idx` ON `metafield` (`owner_type`,`namespace`,`key`);--> statement-breakpoint
CREATE INDEX `metaobject_type_idx` ON `metaobject` (`type`);--> statement-breakpoint
CREATE INDEX `p2m_metaobject_idx` ON `products_to_metaobjects` (`metaobject_id`,`relation_type`);--> statement-breakpoint
CREATE INDEX `p2m_relation_idx` ON `products_to_metaobjects` (`relation_type`);