CREATE TABLE "mcp_oauth_authz_request" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"code_challenge" text NOT NULL,
	"client_state" text,
	"scope" text,
	"resource" text,
	"expires_at" timestamp NOT NULL,
	"consumed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_oauth_client" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text DEFAULT 'dcr' NOT NULL,
	"client_name" text,
	"redirect_uris" text NOT NULL,
	"token_endpoint_auth_method" text DEFAULT 'none' NOT NULL,
	"client_secret_hash" text,
	"grant_types" text NOT NULL,
	"metadata" text DEFAULT '{}' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"refreshed_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "mcp_oauth_code" (
	"code_hash" text PRIMARY KEY NOT NULL,
	"grant_id" integer NOT NULL,
	"client_id" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"code_challenge" text NOT NULL,
	"resource" text,
	"expires_at" timestamp NOT NULL,
	"used_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_oauth_grant" (
	"id" serial PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"sub" text NOT NULL,
	"email" text,
	"name" text,
	"projects" text DEFAULT '[]' NOT NULL,
	"projects_refreshed_at" timestamp,
	"scope" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"revoked_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "mcp_oauth_token" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"grant_id" integer NOT NULL,
	"family_id" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"revoked_at" timestamp,
	"rotated_at" timestamp,
	"last_used_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_mcp_oauth_grant_sub" ON "mcp_oauth_grant" USING btree ("sub");--> statement-breakpoint
CREATE INDEX "idx_mcp_oauth_token_grant" ON "mcp_oauth_token" USING btree ("grant_id");--> statement-breakpoint
CREATE INDEX "idx_mcp_oauth_token_family" ON "mcp_oauth_token" USING btree ("family_id");