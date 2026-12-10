-- PayPal / Venmo payments. Additive and nullable: existing orders are untouched.
ALTER TABLE `orders` ADD `payment_provider` enum('stripe','paypal');--> statement-breakpoint
ALTER TABLE `orders` ADD `paypal_order_id` varchar(64);--> statement-breakpoint
ALTER TABLE `orders` ADD `paypal_capture_id` varchar(64);--> statement-breakpoint
CREATE UNIQUE INDEX `orders_paypal_order_unique` ON `orders` (`paypal_order_id`);
