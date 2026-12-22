import { describeSignalReceiver } from "./signal-receiver.support"

// Стенд транспорту й приймача, стек postgres; тіло — signal-receiver.support.ts.
describeSignalReceiver({ rightsDelivery: true })
