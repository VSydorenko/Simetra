import { describeSignalReceiver } from "./signal-receiver.support"

// Стенд транспорту й приймача, стек postgres; тіло — signal-receiver.support.ts.
// Гейт доставки сигналів прав — лише тут: профіль Supabase заморожено (ADR-0117)
describeSignalReceiver({ rightsDelivery: true })
