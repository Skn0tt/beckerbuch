CREATE TABLE "shopping_list_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"flat_id" uuid NOT NULL,
	"display_text" text NOT NULL,
	"checked" boolean DEFAULT false NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"checked_at" timestamp with time zone,
	CONSTRAINT "shopping_list_items_source" CHECK ("shopping_list_items"."source" in ('manual', 'finalise')),
	CONSTRAINT "shopping_list_items_display_text_len" CHECK (char_length("shopping_list_items"."display_text") >= 1 and char_length("shopping_list_items"."display_text") <= 200)
);
--> statement-breakpoint
ALTER TABLE "shopping_list_items" ADD CONSTRAINT "shopping_list_items_flat_id_flats_id_fk" FOREIGN KEY ("flat_id") REFERENCES "public"."flats"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shopping_list_items_flat_idx" ON "shopping_list_items" USING btree ("flat_id","checked","created_at");