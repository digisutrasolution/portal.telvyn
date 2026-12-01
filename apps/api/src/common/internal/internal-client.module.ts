import { DynamicModule, Global, Module } from "@nestjs/common";
import { API_INTERNAL_CONFIG, type ApiInternalConfig } from "@/config/api-env";
import { InternalServiceClient } from "./internal-client";

/** Provides the api → authn / finance client to the general API module graph (ADR-0025 I3). */
@Global()
@Module({})
export class InternalClientModule {
  static forRoot(config: ApiInternalConfig): DynamicModule {
    return {
      module: InternalClientModule,
      providers: [{ provide: API_INTERNAL_CONFIG, useValue: config }, InternalServiceClient],
      exports: [InternalServiceClient],
    };
  }
}
