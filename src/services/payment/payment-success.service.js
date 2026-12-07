import { getSupabaseAdmin } from '../../config/supabase.js';
import { logError, logInfo } from '../../utils/logger.js';
import { formatAmount } from '../../utils/paymentHelpers.js';
import { activateSubscription } from './subscription.service.js';
import { createInAppNotification } from '../../services/notification.service.js';
import { sendPaymentSuccessEmail } from '../../services/email/paymentEmail.service.js';
import { qualifyAndRewardOnFirstPurchase } from '../referral/referral.service.js';
import { sendAdminOrderAlert } from '../../services/email/adminOrderAlert.service.js';
import { runAgentPipeline } from '../agents/agentPipeline.service.js';

export class PaymentSuccessService {
  static async processPaymentSuccessSideEffects({ transaction, gatewayData, order }) {
    const supabaseAdmin = getSupabaseAdmin();
    
    try {
      let car = null;
      if (transaction.car_id) {
        const { data: carRow, error: carError } = await supabaseAdmin
          .from('cars')
          .select('*')
          .eq('id', transaction.car_id)
          .single();
        if (carError) {
          logError('Failed to fetch car for notifications', {
            error: carError,
            carId: transaction.car_id,
            reference: transaction.reference
          });
        } else {
          car = carRow;
        }
      }
      
      const metadata = typeof transaction.metadata === 'string' 
        ? JSON.parse(transaction.metadata) 
        : (transaction.metadata || {});
      
      const isSubscription = metadata.subscription_id || metadata.is_subscription;
      const paymentType = metadata.payment_type || 'renewal_manual';

      if (order?.order_number) {
        logInfo('[Payment Success] Order created', { orderNumber: order.order_number });
        await this._startProcessing(order, transaction.reference);
        // Assign a fulfilment agent + open the payout ledger row. Side effect
        // only — runAgentPipeline never throws and must not delay the webhook.
        try {
          await runAgentPipeline({ orderType: 'regular', order });
        } catch (agentErr) {
          logError('Agent pipeline failed (non-fatal)', {
            error: agentErr.message,
            orderNumber: order.order_number,
            reference: transaction.reference,
          });
        }
      } else {
        logError('No order found for transaction', { reference: transaction.reference });
      }
      
      if (isSubscription && metadata.subscription_id && gatewayData?.authorization) {
        await this._activateSubscription(metadata.subscription_id, gatewayData.authorization, transaction.reference);
      }

      // Referral rewards — first qualifying purchase only. Never fail payment.
      // Run before notification early-return so missing email cannot skip rewards.
      try {
        await qualifyAndRewardOnFirstPurchase({
          userId: transaction.user_id,
          transaction,
        });
      } catch (referralErr) {
        logError('Referral reward side-effect failed (non-fatal)', {
          error: referralErr,
          reference: transaction.reference,
          userId: transaction.user_id,
        });
      }
      
      const { data: profile, error: profileError } = await supabaseAdmin
        .from('profiles')
        .select('email, first_name, last_name, user_id')
        .eq('id', transaction.user_id)
        .single();

      // Alert ops before the profile early-return below: a paid order with a
      // broken profile is exactly the one someone needs to look at by hand.
      // Scheduled orders are deliberately NOT alerted here — ops gets its
      // alert when the renewal window opens (renewal sweeper), so early
      // payments never rot in the inbox for months.
      if (order?.status === 'scheduled') {
        logInfo('[Payment Success] Scheduled order held — ops alert deferred to window', {
          orderNumber: order?.order_number,
          scheduledFor: order?.scheduled_for,
        });
      } else {
        await sendAdminOrderAlert({
          orderNumber: order?.order_number,
          customerName: [profile?.first_name, profile?.last_name].filter(Boolean).join(' ') || 'Unknown customer',
          customerEmail: profile?.email || 'unknown',
          amountNaira: transaction.amount / 100,
          reference: transaction.reference,
          paymentType,
          plateNumber: car?.plate_number,
        });
      }

      if (profileError || !profile?.email) {
        logError('Failed to fetch profile for notifications', {
          error: profileError,
          userId: transaction.user_id,
          reference: transaction.reference
        });
        return;
      }

      const scheduleIds = Array.isArray(metadata?.paymentScheduleId)
        ? metadata.paymentScheduleId
        : metadata?.paymentScheduleId ? [metadata.paymentScheduleId] : [];

      const formatScheduleName = (id) =>
        String(id).split('_').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

      const documentNames = scheduleIds.length > 0
        ? scheduleIds.map(formatScheduleName)
        : null;

      await Promise.all([
        this._sendEmailNotification({
          email: profile.email,
          firstName: profile.first_name || 'User',
          amount: transaction.amount,
          reference: transaction.reference,
          orderNumber: order?.order_number,
          carDetails: car,
          documentNames,
          paymentType,
          scheduledFor: order?.status === 'scheduled' ? order?.scheduled_for : null,
          wantsDelivery: Boolean(order?.delivery_address || metadata.delivery_details?.address || metadata.delivery_address)
        }),
        this._sendInAppNotification({
          userId: transaction.user_id,
          amount: transaction.amount,
          orderNumber: order?.order_number,
          documentNames,
          paymentType,
          scheduledFor: order?.status === 'scheduled' ? order?.scheduled_for : null
        })
      ]);
      
    } catch (error) {
      logError('Process payment success side-effects error', {
        error,
        reference: transaction.reference,
        transactionId: transaction.id,
        stack: error.stack
      });
      throw error;
    }
  }

  // A paid order is work the ops team has to do, so it goes straight to
  // processing. Leaving it pending until an admin clicked "Mark In Progress"
  // made the user's tracker sit on "Payment received" for no reason.
  // assigned_to stays null: nobody has picked it up yet.
  static async _startProcessing(order, reference) {
    if (order.status !== 'pending') return;
    try {
      const { error } = await getSupabaseAdmin()
        .from('renewal_orders')
        .update({
          status: 'processing',
          processing_started_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', order.id)
        .eq('status', 'pending');
      if (error) throw error;
      order.status = 'processing';
      logInfo('[Payment Success] Order moved to processing', { orderNumber: order.order_number });
    } catch (error) {
      logError('Failed to move order to processing (non-fatal)', {
        error: error.message,
        orderNumber: order.order_number,
        reference,
      });
    }
  }

  static async _activateSubscription(subscriptionId, authorization, reference) {
    try {
      await activateSubscription(
        subscriptionId,
        authorization.authorization_code,
        {
          card_type: authorization.card_type,
          last4: authorization.last4,
          exp_month: authorization.exp_month,
          exp_year: authorization.exp_year,
          bank: authorization.bank
        }
      );
      logInfo('[Payment Success] Subscription activated', { subscriptionId });
    } catch (subError) {
      logError('Failed to activate subscription', {
        error: subError,
        subscriptionId,
        reference
      });
    }
  }

  static async _sendEmailNotification({ email, firstName, amount, reference, orderNumber, carDetails, documentNames, paymentType, scheduledFor = null, wantsDelivery = false }) {
    try {
      logInfo('[Payment Success] Attempting to send email', { email, reference, orderNumber });
      const result = await sendPaymentSuccessEmail({
        to: email,
        firstName,
        amount,
        reference,
        orderNumber: orderNumber || null,
        carDetails,
        documentNames,
        paymentType,
        scheduledFor,
        wantsDelivery
      });
      logInfo('[Payment Success] Email sent successfully', { email, reference, emailId: result?.id });
    } catch (emailError) {
      logError('Failed to send payment success email', {
        error: emailError.message,
        email,
        reference
      });
    }
  }

  static async _sendInAppNotification({ userId, amount, orderNumber, documentNames, paymentType, scheduledFor = null }) {
    try {
      const docPart = documentNames?.length > 0 ? ` for ${documentNames.join(', ')}` : '';
      const isPlateNumber = paymentType === 'plate_number';
      const isDriverLicense = paymentType === 'driver_license';
      const productLabel = isDriverLicense ? 'driver\'s license' : isPlateNumber ? 'plate number application' : 'renewal';
      const message = scheduledFor
        ? `Payment of ${formatAmount(amount)} successful${docPart}! Order ${orderNumber} is scheduled — processing starts ${scheduledFor}.`
        : orderNumber
          ? `Payment of ${formatAmount(amount)} successful${docPart}! Order ${orderNumber} is now being processed for your ${productLabel}.`
          : `Payment of ${formatAmount(amount)} successful${docPart}! Your ${productLabel} is being processed.`;
      
      await createInAppNotification(
        userId,
        'payment',
        'payment_success',
        message
      );
      logInfo('[Payment Success] In-app notification created', { userId });
    } catch (notifError) {
      logError('Failed to create in-app notification', {
        error: notifError,
        userId
      });
    }
  }
}
