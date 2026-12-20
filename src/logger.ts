export class Logger {
  private currentStep = 1;
  private totalSteps = 8;

  setTotalSteps(total: number) {
    this.totalSteps = total;
  }

  step(message: string) {
    console.log(`[${this.currentStep}/${this.totalSteps}] ${message}`);
    this.currentStep++;
  }

  info(message: string) {
    console.log(`  -> ${message}`);
  }

  warn(message: string) {
    console.warn(`  [WARN] ${message}`);
  }

  error(message: string, error?: any) {
    console.error(`  [ERROR] ${message}`);
    if (error) {
      console.error(error);
    }
  }

  success(message: string) {
    console.log(`\n✅ SUCCESS: ${message}\n`);
  }
}

export const logger = new Logger();
