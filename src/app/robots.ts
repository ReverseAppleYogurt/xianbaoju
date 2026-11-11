import type { MetadataRoute } from "next";
import { buildRobots } from "@/lib/seo-geo";

export default function robots(): MetadataRoute.Robots {
  return buildRobots();
}
